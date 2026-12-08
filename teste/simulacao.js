// Teste: roda o bot.js de verdade com WhatsApp, Make e sharp simulados.
// Uso: npm test   (tem que dar "TODOS OS TESTES PASSARAM" antes de publicar)
// Roda o bot.js real com WhatsApp/Make/sharp simulados
const Module = require('module');
const EventEmitter = require('events');
const os = require('os'), fs = require('fs'), path = require('path');
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-'));
process.env.DATA_DIR = DATA; process.env.MAKE_WEBHOOK = 'https://make/hook'; process.env.PORT = '0';
process.env.RENDER_EXTERNAL_URL = 'https://bot.test';

// --- cópia fiel de src/Utils/messages.ts (Baileys 7.0.0) ---
function getContentType(content) { if (content) { const keys = Object.keys(content); return keys.find(k => (k === 'conversation' || k.includes('Message')) && k !== 'senderKeyDistributionMessage'); } }
function normalizeMessageContent(content) { if (!content) return undefined; for (let i = 0; i < 5; i++) { const inner = f(content); if (!inner) break; content = inner.message; } return content;
  function f(m) { return m?.ephemeralMessage || m?.viewOnceMessage || m?.documentWithCaptionMessage || m?.viewOnceMessageV2 || m?.viewOnceMessageV2Extension || m?.editedMessage || m?.associatedChildMessage || m?.groupStatusMessage || m?.groupStatusMessageV2; } }

const enviados = [], makes = [];
let sock;
const fakeBaileys = {
  default: () => { sock = { ev: new EventEmitter(), user: { id: '553100000000:1@s.whatsapp.net' },
      sendMessage: async (jid, payload, opts) => { enviados.push({ jid, payload, opts }); return { key: { id: 'G8-' + enviados.length, remoteJid: jid, fromMe: true } }; },
      groupFetchAllParticipating: async () => ({ 'ORIG@g.us': { subject: 'Ronei Repasse' }, 'DEST@g.us': { subject: 'MINAS BRASIL REPASSE GRUPO 8' } }),
      end: () => {}, updateMediaMessage: async () => {} }; return sock; },
  useMultiFileAuthState: async () => ({ state: {}, saveCreds: () => {} }),
  DisconnectReason: { loggedOut: 401 },
  downloadMediaMessage: async () => Buffer.from('IMG'),
  normalizeMessageContent, getContentType,
};
const fakeSharp = () => { const o = { resize: () => o, blur: () => o, modulate: () => o, jpeg: () => o, png: () => o, composite: () => o, toBuffer: async () => Buffer.from('IMG1080') }; return o; };
const fakeAxios = { post: async (url, body) => { makes.push(body); return { status: 200, data: {} }; } };
const orig = Module._load;
Module._load = function (req, ...a) {
  if (req === '@whiskeysockets/baileys') return fakeBaileys;
  if (req === 'sharp') return fakeSharp;
  if (req === 'axios') return fakeAxios;
  if (req === 'qrcode') return { toDataURL: async () => 'data:' };
  if (req === 'pino') return () => ({});
  if (req === 'dotenv') return { config: () => {} };
  return orig.call(this, req, ...a);
};
require(path.resolve(process.argv[2] || "bot.js"));

const sleep = ms => new Promise(r => setTimeout(r, ms));
const now = () => Math.floor(Date.now() / 1000);
const anuncio = 'Onix Premier Aut.\n2022\n101 mil km\nPneus bons\nLaudo aprovado ✅\n\n✅✅ipva 26 pago✅✅\n\nFipe: 78.783\nValor: 59.990';
let falhas = 0;
const check = (nome, ok, extra = '') => { console.log(`${ok ? 'OK  ' : 'FALHOU'} ${nome} ${extra}`); if (!ok) falhas++; };
const up = (messages, type = 'notify') => sock.ev.emit('messages.upsert', { messages, type });
const msg = (id, message, extra = {}) => ({ key: { id, remoteJid: 'ORIG@g.us', fromMe: false, participant: 'x@lid' }, messageTimestamp: now(), message, ...extra });

(async () => {
  await sleep(50);
  sock.ev.emit('connection.update', { connection: 'open' });
  await sleep(3300);   // busca de grupos

  // 1) Anúncio com a chave do grupo grudada (caso do Onix de hoje)
  up([msg('A1', { senderKeyDistributionMessage: { groupId: 'ORIG@g.us', axolotlSenderKeyDistributionMessage: 'x' }, imageMessage: { caption: anuncio, mimetype: 'image/jpeg' }, messageContextInfo: {} })]);
  await sleep(200);
  let e = enviados.at(-1);
  check('1. Anúncio com senderKeyDistributionMessage vai pro Grupo 8', e && e.jid === 'DEST@g.us' && e.payload.image);
  check('   Fipe igual / Valor +2.000 / km igual', e && /Fipe: 78\.783/.test(e.payload.caption) && /Valor: 61\.990/.test(e.payload.caption) && /101 mil km/.test(e.payload.caption), JSON.stringify(e?.payload.caption.split('\n').slice(-2)));
  check('   Postou no Instagram', makes.length === 1 && makes[0].action === 'post');

  // 2) Mesmo id de novo (reentrega) -> não duplica
  const n2 = enviados.length;
  up([msg('A1', { imageMessage: { caption: anuncio } })]);
  await sleep(100);
  check('2. Reentrega do mesmo id não duplica', enviados.length === n2);

  // 3) Mensagem que ficou na fila durante reconexão (append/offline)
  up([msg('A3', { imageMessage: { caption: 'Pulse Drive Aut.\n2023\n92 mil km\nFipe: 86.908\nValor: 69.990', mimetype: 'image/jpeg' } })], 'append');
  await sleep(200);
  e = enviados.at(-1);
  check('3. Mensagem entregue depois da reconexão (append) vai pro Grupo 8', e && /Valor: 71\.990/.test(e.payload.caption || ''));
  // append antiga (>24h) e de outro grupo: ignora
  const n3 = enviados.length;
  up([msg('A3b', { conversation: 'velha' }, { messageTimestamp: now() - 30 * 3600 }), { key: { id: 'X', remoteJid: 'OUTRO@g.us' }, messageTimestamp: now(), message: { conversation: 'oi' } }], 'append');
  await sleep(100);
  check('   append antiga (>24h) / de outro grupo é ignorada', enviados.length === n3);

  // 4) Ilegível e depois reenviada com o mesmo id
  up([msg('A4', undefined, { messageStubType: 2, messageStubParameters: ['Key used already or never filled'] })]);
  await sleep(100);
  check('4. Ilegível não envia nada', enviados.length === n3);
  up([msg('A4', { imageMessage: { caption: 'Toro Ultra 2.0 Aut.\n2023\nFipe: 150.000\nValor: 120.000', mimetype: 'image/jpeg' } })]);
  await sleep(200);
  check('   Quando o WhatsApp reenvia (mesmo id), vai pro Grupo 8', /Valor: 122\.000/.test(enviados.at(-1)?.payload.caption || ''));

  // 5) Mensagem temporária / filha de álbum (embrulhada)
  up([msg('A5', { ephemeralMessage: { message: { imageMessage: { caption: 'Corolla\n2024\nFipe: 138.760\nValor: 108.990', mimetype: 'image/jpeg' } } } })]);
  await sleep(200);
  check('5. Mensagem temporária vai pro Grupo 8', /Valor: 110\.990/.test(enviados.at(-1)?.payload.caption || ''));
  const mk5 = makes.length;
  up([msg('A5b', { associatedChildMessage: { message: { imageMessage: { mimetype: 'image/jpeg' } } } })]);
  await sleep(200);
  check('   Foto extra do álbum vai pro Grupo 8 e NÃO pro Instagram', enviados.at(-1)?.payload.image && makes.length === mk5);

  // 6) Reação, enquete -> ignora sem erro
  const n6 = enviados.length;
  up([msg('A6', { reactionMessage: { text: '👍' } }), msg('A6b', { senderKeyDistributionMessage: {}, messageContextInfo: {} })]);
  await sleep(100);
  check('6. Reação / só chave de criptografia: ignoradas', enviados.length === n6);

  // 7) Redução de preço: grupo sim, Instagram não
  const mk7 = makes.length;
  up([msg('A7', { imageMessage: { caption: 'Abaixou!!! C4 Cactus\n133 mil km\nFipe: 98.500\nValor: 79.990', mimetype: 'image/jpeg' } })]);
  await sleep(200);
  check('7. "Abaixou" vai pro grupo e não pro Instagram', /Valor: 81\.990/.test(enviados.at(-1)?.payload.caption || '') && makes.length === mk7);

  // 8) VENDIDO citando o anúncio A1 -> responde em cima no Grupo 8
  up([msg('A8', { extendedTextMessage: { text: 'Vendido ✅', contextInfo: { stanzaId: 'A1' } } })]);
  await sleep(200);
  e = enviados.at(-1);
  check('8. VENDIDO responde em cima do anúncio no Grupo 8', e && e.opts?.quoted && /VENDIDO/.test(e.payload.text));

  // 9) Texto puro
  up([msg('A9', { conversation: 'Bom dia pessoal' })]);
  await sleep(100);
  check('9. Texto simples vai pro Grupo 8', enviados.at(-1)?.payload.text === 'Bom dia pessoal');

  // 10) Persistência do dedup (reinício)
  await sleep(100);
  process.emit('SIGTERM');
  await sleep(300);
  const d = JSON.parse(fs.readFileSync(path.join(DATA, 'msgs_processadas.json'), 'utf8'));
  check('10. IDs processados salvos no disco (sobrevive a deploy)', d.vistos && d.vistos.A1 && d.vistos.A3 && !d.vistos.X);
  console.log(falhas ? `\n${falhas} FALHA(S)` : '\nTODOS OS TESTES PASSARAM');
  process.exit(falhas ? 1 : 0);
})();
