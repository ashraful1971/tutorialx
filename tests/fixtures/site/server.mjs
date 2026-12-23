// Tiny multi-page site used to test capture-script discovery. Prints {"origin": "..."} when ready.
import { createServer } from 'node:http';

const page = (title, body) =>
  `<!doctype html><html><head><title>${title}</title></head><body>
<header><nav><a href="/">Home</a> <a href="/features">Features</a> <a href="/pricing">Pricing</a> <a href="/logout">Log out</a> <a href="https://elsewhere.example.com/">Partner</a></nav></header>
<main>${body}</main></body></html>`;

const pages = {
  '/': page(
    'Acme Projects',
    `<h1>Acme Projects</h1><p>Keep every project in one place.</p>
<input type="search" aria-label="Search projects">
<h2>Track work</h2><p>Tasks, owners and deadlines.</p>
<h2>Share updates</h2><p>Post a note and everyone is notified.</p>`,
  ),
  '/features': page('Features', '<h1>Features</h1><p>Dashboards, reports and roles.</p>'),
  '/pricing': page('Pricing', '<h1>Pricing</h1><p>Free for small teams.</p>'),
  '/logout': page('Logged out', '<h1>Logged out</h1>'),
};

const server = createServer((request, response) => {
  const body = pages[new URL(request.url, 'http://x').pathname];
  response.writeHead(body ? 200 : 404, { 'content-type': 'text/html' });
  response.end(body ?? page('Not found', '<h1>Not found</h1>'));
});
server.listen(0, '127.0.0.1', () =>
  console.log(JSON.stringify({ origin: `http://127.0.0.1:${server.address().port}` })),
);
