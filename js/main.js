import { readShareFromHash } from './config.js';
import { createChat } from './chat.js';
import { mountSetup } from './setup.js';

const LEAVE_WARNING = 'Leave this chat? It isn’t saved anywhere, so it and its pages will be lost. ⌘/Ctrl+S saves it as session.md first.';

let shared = null;
let linkError = null;
try {
  shared = readShareFromHash(location.hash);
} catch (e) {
  linkError = e;
}

const chat = shared ? createChat({ shared }) : null;
const here = location.href;
let leaving = false; // the user already agreed to lose the chat: don't ask again on the way out

// Connect, Back/Forward, or pasting another link into this tab starts over with the new hash.
window.addEventListener('hashchange', () => {
  if (chat?.unsaved() && !confirm(LEAVE_WARNING)) return history.replaceState(null, '', here);
  leaving = true;
  location.reload();
});
window.addEventListener('beforeunload', (e) => {
  if (leaving || !chat?.unsaved()) return;
  e.preventDefault();
  e.returnValue = true; // browsers before the preventDefault() form
});

if (chat) chat.mount();
else mountSetup({ window, error: linkError });
