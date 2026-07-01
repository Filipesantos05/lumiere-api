// sms-worker.js — Worker de envio de SMS (corre em paralelo com a API)
// Executa com: node sms-worker.js
// Em produção usa PM2 ou executa como serviço separado

require('dotenv').config();
const cron = require('node-cron');
const db   = require('./db');

// ─── Cliente Vonage (HTTP puro, sem SDK extra) ─────────────────────────────
async function enviarViaSMS(numero, mensagem) {
  const https  = require('https');
  const params = new URLSearchParams({
    api_key:    process.env.VONAGE_API_KEY,
    api_secret: process.env.VONAGE_API_SECRET,
    from:       process.env.VONAGE_FROM || 'LumierePT',
    to:         numero.replace(/\s+/g, ''),   // remove espaços
    text:       mensagem,
    type:       'unicode',                     // suporta emojis e acentos
  });

  return new Promise((resolve, reject) => {
    const req = https.request(
      `https://rest.nexmo.com/sms/json`,
      { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } },
      (res) => {
        let data = '';
        res.on('data', chunk => data += chunk);
        res.on('end', () => {
          try {
            const parsed = JSON.parse(data);
            const msg = parsed.messages?.[0];
            if (msg?.status === '0') {
              resolve({ provider_id: msg['message-id'], custo: parseFloat(msg['message-price'] || 0) });
            } else {
              reject(new Error(msg?.['error-text'] || 'Vonage: erro desconhecido'));
            }
          } catch (e) { reject(e); }
        });
      }
    );
    req.on('error', reject);
    req.write(params.toString());
    req.end();
  });
}

// ─── Processar fila de SMS ─────────────────────────────────────────────────
async function processarFila() {
  let pendentes;
  try {
    const { rows } = await db.query(`SELECT * FROM v_sms_para_enviar LIMIT 20`);
    pendentes = rows;
  } catch (e) {
    console.error('[Worker] Erro ao ler fila:', e.message);
    return;
  }

  if (pendentes.length === 0) return;

  console.log(`[Worker] ${pendentes.length} SMS a enviar…`);

  for (const sms of pendentes) {
    try {
      // Em modo de desenvolvimento, apenas simula o envio
      if (process.env.NODE_ENV !== 'production') {
        console.log(`[DEV] SMS simulado → ${sms.numero_destino} [${sms.tipo}]`);
        console.log(`      "${sms.mensagem.slice(0, 60)}…"`);
        await db.query(
          `UPDATE sms_log
              SET estado = 'entregue', provider_id = $1, custo = 0, enviado_em = NOW(), entregue_em = NOW()
            WHERE id = $2`,
          [`DEV-${sms.id}`, sms.id]
        );
        continue;
      }

      // Produção: enviar via Vonage
      const { provider_id, custo } = await enviarViaSMS(sms.numero_destino, sms.mensagem);
      await db.query(
        `UPDATE sms_log
            SET estado = 'enviado', provider_id = $1, custo = $2, enviado_em = NOW()
          WHERE id = $3`,
        [provider_id, custo, sms.id]
      );
      console.log(`[Worker] ✓ Enviado ${sms.id} → ${sms.numero_destino} [${provider_id}]`);

    } catch (e) {
      console.error(`[Worker] ✗ Falhou ${sms.id}:`, e.message);
      await db.query(
        `UPDATE sms_log SET estado = 'falhou' WHERE id = $1`,
        [sms.id]
      );
    }

    // Pequena pausa entre envios para não sobrecarregar a API
    await new Promise(r => setTimeout(r, 150));
  }
}

// ─── Agendar execução ──────────────────────────────────────────────────────
// A cada minuto verifica se há SMS para enviar
cron.schedule('* * * * *', () => {
  processarFila().catch(e => console.error('[Worker] Erro não tratado:', e.message));
});

console.log('📱  SMS Worker ativo — verificando a cada minuto');
console.log(`    Modo: ${process.env.NODE_ENV === 'production' ? '🚀 PRODUÇÃO (Vonage real)' : '🧪 DEV (simulado)'}\n`);

// Executar imediatamente ao arrancar
processarFila();
