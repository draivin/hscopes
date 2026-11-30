import * as path from 'path';

export function run(): Promise<void> {
  const Mocha: typeof import('mocha') = require('mocha').Mocha;
  const mocha = new Mocha({ ui: 'tdd', color: true, timeout: 8000 });
  mocha.addFile(path.join(__dirname, 'document.test.js'));
  mocha.addFile(path.join(__dirname, 'extension.test.js'));

  return new Promise((resolve, reject) => {
    mocha.run((failures: number) => {
      if (failures > 0) reject(new Error(`${failures} HyperScopes tests failed`));
      else resolve();
    });
  });
}
