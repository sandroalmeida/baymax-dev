// Stands in for Chrome: answers /json/version, writes DevToolsActivePort to the profile given as
// argv[2], and records in argv[3] that it saw SIGTERM. With argv[4] "die" it exits instead; with
// "silent" it never opens an endpoint.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import process from 'node:process';
import { setInterval } from 'node:timers';

const [profile, record, mode] = process.argv.slice(2);
fs.mkdirSync(profile, { recursive: true });
process.on('SIGTERM', () => {
  fs.writeFileSync(record, String(process.pid));
  process.exit(0);
});
if (mode === 'die') {
  process.stderr.write('fake browser refused to start\n');
  process.exit(7);
}
if (mode === 'silent') {
  setInterval(() => {}, 1000);
} else {
  const server = http.createServer((_request, response) => response.end('{}'));
  server.listen(0, '127.0.0.1', () => {
    fs.writeFileSync(
      path.join(profile, 'DevToolsActivePort'),
      `${server.address().port}\n/devtools/browser/fake\n`,
    );
    fs.writeFileSync(`${record}.pid`, String(process.pid));
  });
}
