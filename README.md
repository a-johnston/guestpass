# Guestpass

A static chat front-end for any OpenAI-compatible server with tools for rendering widgets onto the page. After connecting to a server, a shareable url can be copied so others can easily connect using the same info. Prefers `/responses` and falls back to `/chat/completions`.

Model-authored HTML widgets run in `<iframe sandbox="allow-scripts …">` without `allow-same-origin`. Widgets cannot reach the parent page's DOM, JS state (including the API key) or storage. Widgets can still load scripts from CDNs and make network requests. Individual widgets can coordinate through the `kv` store.

## Development

Use Node.js 22+, npm, and Python 3.

```sh
npm ci
npm run build  # Run after source changes
npm test
python3 -m http.server --directory dist

python3 dev/mock_server.py --key sk-test  # Runs the mock server on localhost:8099
```

The mock server supports the following options:
```
--no-tools
--no-reasoning
--no-vision
--no-documents
--no-tool-images
--one-model (only advertises mock-1 and not mock-2)
--load-seconds N (reports model status and takes N seconds to load another model)
--hide-ctx (hides context size from /models and /props)
--no-responses (only serves /v1/chat/completions and not /v1/responses)
--stateless-responses (refuses previous_response_id)
--ctx-limit N (streams a cut off tool call)
```
Run the mock server's tests with `python3 -m unittest discover -s test -p '*_test.py'`.

The mock server has scripted responses: `call:{"name":"kv","args":{},"loop":true}` keeps reasoning and calling tools (for compaction and the round limit); `call:{"name":"patch","args":{…}}` makes it emit exactly that tool call, "slow" streams ~3s of reasoning (for testing queued messages), "pane" opens a pane, "inline" renders a widget, "think" streams reasoning, and anything else gets echoed back as markdown.

## Deployment

Serve only the static generated content in `dist/`. For GitHub Pages, set the Build and Deployment source to Github Actions instead of deploying from main directly. The Pages workflow runs tests and builds the site when `main` is pushed.

## License

[Apache 2.0](LICENSE). Third-party licenses for the bundled dependencies are included in `dist/licenses/`.
