"""HTTP regressions for the stdlib development server (no browser or dependencies)."""
import importlib.util
import json
from pathlib import Path
import threading
import time
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer

spec = importlib.util.spec_from_file_location('mock_server', Path(__file__).parents[1] / 'dev/mock_server.py')
mock = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mock)


class MockServerTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        mock.Handler.key = 'sk-test'
        mock.Handler.hide_ctx = True
        mock.Handler.ctx_limit = 3000
        cls.server = ThreadingHTTPServer(('127.0.0.1', 0), mock.Handler)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.base = f'http://127.0.0.1:{cls.server.server_port}'

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join()

    def request(self, path, body=None):
        return urllib.request.urlopen(urllib.request.Request(
            self.base + path, data=json.dumps(body).encode() if body is not None else None,
            headers={'Authorization': 'Bearer sk-test', 'Content-Type': 'application/json'})).read().decode()

    def test_hidden_window(self):
        self.assertNotIn('n_ctx', self.request('/v1/models'))
        self.assertNotIn('n_ctx', self.request('/props'))

    def test_limit_both_dialects(self):
        chat = self.request('/v1/chat/completions', {'messages': [{'role': 'user', 'content': 'x' * 13000}], 'stream_options': {'include_usage': True}})
        self.assertIn('"finish_reason": "length"', chat)
        self.assertIn('"total_tokens": 3000', chat)
        response = self.request('/v1/responses', {'input': [{'role': 'user', 'content': 'x' * 13000}]})
        self.assertIn('"finish_reason": "length"', response)
        self.assertIn('"total_tokens": 3000', response)
        self.assertIn('function_call_arguments.delta', response)

    def test_output_cannot_exceed_the_hard_window(self):
        messages = [{'role': 'user', 'content': 'call:{"name":"kv","loop":true}'},
                    {'role': 'tool', 'content': 'x' * 11400}]
        for path, key in [('/v1/chat/completions', 'messages'), ('/v1/responses', 'input')]:
            data = self.request(path, {
                key: messages,
                'tools': [{'type': 'function', 'function': {'name': 'kv'}}],
                'stream_options': {'include_usage': True},
            })
            chunks = [json.loads(line[6:]) for line in data.splitlines() if line.startswith('data: {')]
            usage = next(c['usage'] if 'usage' in c else c['response']['usage'] for c in chunks
                         if 'usage' in c or c.get('type') == 'response.completed')
            self.assertEqual(usage['total_tokens'], 3000)
            self.assertIn('"finish_reason": "length"', data)

    def test_loop_generates_compactable_history(self):
        result = self.request('/v1/chat/completions', {
            'messages': [{'role': 'user', 'content': 'call:{"name":"kv","args":{},"loop":true}'},
                         {'role': 'tool', 'tool_call_id': 'c', 'content': '{}'}],
            'tools': [{'type': 'function', 'function': {'name': 'kv'}}],
        })
        self.assertIn('"reasoning_content":', result)
        self.assertIn('"finish_reason": "tool_calls"', result)

    def test_invalid_arguments_both_dialects(self):
        bodies = [('/v1/chat/completions', {'messages': [{'role': 'assistant', 'tool_calls': [{'id': 'a', 'function': {'name': 'edit', 'arguments': '{"id": "a'}}]}]}),
                  ('/v1/responses', {'input': [{'type': 'function_call', 'call_id': 'a', 'name': 'edit', 'arguments': '{"id": "a'}]})]
        for path, body in bodies:
            with self.assertRaises(urllib.error.HTTPError) as caught:
                self.request(path, body)
            self.assertEqual(caught.exception.code, 400)
            with caught.exception as error:
                self.assertIn('Unterminated string starting at', error.read().decode())

    def test_models_offer_efforts_like_the_launcher(self):
        models = json.loads(self.request('/v1/models'))['data']
        self.assertEqual([m['id'] for m in models], ['mock-1', 'mock-2'])
        self.assertEqual(models[0]['reasoning']['default_effort'], 'medium')
        self.assertNotIn('reasoning', models[1])
        self.assertNotIn('context_length', models[1], 'hidden with the window')

    def streamed_text(self, data):
        text = ''
        for line in data.splitlines():
            if not line.startswith('data: {'):
                continue
            c = json.loads(line[6:])
            text += c.get('delta', '') if c.get('type') == 'response.output_text.delta' else \
                ''.join(ch.get('delta', {}).get('content') or '' for ch in c.get('choices', []))
        return text

    def test_echo_reports_model_and_effort(self):
        chat = self.request('/v1/chat/completions', {'model': 'mock-2', 'messages': [{'role': 'user', 'content': 'hi'}]})
        self.assertIn('| mock-2 | - |', self.streamed_text(chat))
        response = self.request('/v1/responses', {'model': 'mock-1', 'reasoning': {'effort': 'low'},
                                                  'input': [{'role': 'user', 'content': 'hi'}]})
        self.assertIn('| mock-1 | low |', self.streamed_text(response))
        with self.assertRaises(urllib.error.HTTPError) as caught:
            self.request('/v1/chat/completions', {'model': 'mock-1', 'reasoning_effort': 'xhigh', 'messages': []})
        self.assertEqual(caught.exception.code, 400)
        caught.exception.close()

    def test_model_cannot_change_within_a_chain(self):
        first = self.request('/v1/responses', {'model': 'mock-1', 'input': [{'role': 'user', 'content': 'hi'}]})
        rid = json.loads(next(line[6:] for line in first.splitlines() if '"response.completed"' in line))['response']['id']
        with self.assertRaises(urllib.error.HTTPError) as caught:
            self.request('/v1/responses', {'model': 'mock-2', 'previous_response_id': rid, 'input': []})
        self.assertEqual(caught.exception.code, 400)
        with caught.exception as error:
            self.assertIn('Cannot change models', error.read().decode())
        self.assertIn('response.completed', self.request('/v1/responses', {'model': 'mock-1', 'previous_response_id': rid, 'input': []}))


    def test_switching_models_loads_like_router_mode(self):
        status = lambda: {m['id']: m['status']['value'] for m in json.loads(self.request('/v1/models'))['data']}
        mock.Handler.load_seconds = 0.3
        try:
            self.assertEqual(status(), {'mock-1': 'loaded', 'mock-2': 'unloaded'})
            switch = threading.Thread(target=self.request, args=(
                '/v1/chat/completions', {'model': 'mock-2', 'messages': [{'role': 'user', 'content': 'hi'}]}))
            switch.start()
            time.sleep(0.1)
            self.assertEqual(status(), {'mock-1': 'unloaded', 'mock-2': 'loading'})
            switch.join()
            self.assertEqual(status(), {'mock-1': 'unloaded', 'mock-2': 'loaded'})
        finally:
            mock.Handler.load_seconds = 0
            mock.Handler.loaded_model = 'mock-1'


if __name__ == '__main__':
    unittest.main()
