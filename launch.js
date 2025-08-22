const { spawn } = require('child_process');
const path = require('path');

// 1) Levantar servidor
const server = spawn('node', [path.join(__dirname, 'server.js')], { stdio: 'inherit' });

// 2) Detectar sistema y lanzar Chrome en kiosk
let cmd, args;
if (process.platform === 'win32') {
  cmd = 'cmd';
  args = ['/c', 'start', 'chrome', '--kiosk', 'http://localhost:3000/?clock=1'];
} else if (process.platform === 'darwin') {
  cmd = 'open';
  args = ['-a', 'Google Chrome', '--args', '--kiosk', 'http://localhost:3000/?clock=1'];
} else {
  cmd = 'google-chrome';
  args = ['--kiosk', 'http://localhost:3000/?clock=1'];
}
spawn(cmd, args, { stdio: 'ignore', detached: true });
