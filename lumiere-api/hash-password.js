// scripts/hash-password.js
// Corre uma vez para gerar o hash da tua password de admin
// Uso: node scripts/hash-password.js
// ou:  node scripts/hash-password.js MinhaPassword123

const crypto   = require('crypto');
const readline = require('readline');
const sha256   = (s) => crypto.createHash('sha256').update(s).digest('hex');

const password = process.argv[2];

if (password) {
  const hash = sha256(password);
  console.log('\nHash gerado:');
  console.log(hash);
  console.log('\nCopia esta linha para o Railway (Environment Variables):');
  console.log(`ADMIN_PASSWORD_HASH=${hash}\n`);
  process.exit(0);
}

// Modo interativo
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
rl.question('Nova password para o dashboard: ', (pw) => {
  if (pw.length < 6) {
    console.error('A password deve ter pelo menos 6 caracteres.');
    process.exit(1);
  }
  const hash = sha256(pw);
  console.log('\nHash gerado:');
  console.log(hash);
  console.log('\nCopia esta linha para o Railway (Environment Variables):');
  console.log(`ADMIN_PASSWORD_HASH=${hash}\n`);
  rl.close();
});
