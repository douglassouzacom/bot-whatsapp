// =============================================================================
//  BOT MINAS BRASIL REPASSE — versão enxuta
//  Faz só o básico:
//    1. Escuta o grupo do Ronei e reencaminha os carros pro GRUPO 8 (+ACRESCIMO no preço)
//    2. Posta o carro no Instagram (via Make.com)
//    3. Marca VENDIDO / RESERVADO no GRUPO 8 (e VENDIDO no Instagram)
//    4. Manda o aviso com as regras da casa todo dia no GRUPO 8
// =============================================================================
require('dotenv').config();

const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, downloadMediaMessage,
        normalizeMessageContent, getContentType } = require('@whiskeysockets/baileys');
const QRCode = require('qrcode');
const pino   = require('pino');
const http   = require('http');
const sharp  = require('sharp');
const fs     = require('fs');
const path   = require('path');
const axios  = require('axios');

// Silencia o ruído interno do Baileys (sessões Signal)
const _warn = console.warn.bind(console);
const _BAILEYS_RE = /Closing open session|Closing session:|SessionEntry|_chains|chainKey|registrationId|currentRatchet|ephemeralKeyPair|rootKey|indexInfo|baseKey|remoteIdentityKey/;
console.warn = (...a) => { if (!a.some(x => _BAILEYS_RE.test(String(x)))) _warn(...a); };

// =============================================
//  CONFIGURAÇÃO (variáveis de ambiente no Render)
// =============================================
const _envInt = (v, def) => { const n = parseInt(v, 10); return Number.isNaN(n) ? def : n; };
const GRUPO_ORIGEM_NOME  = process.env.GRUPO_ORIGEM_NOME  || 'Ronei repasse';
const GRUPO_DESTINO_NOME = process.env.GRUPO_DESTINO_NOME || 'MINAS BRASIL REPASSE GRUPO 8';
const GRUPO_AVISO_NOME   = process.env.GRUPO_AVISO_NOME   || GRUPO_DESTINO_NOME;
const ACRESCIMO          = 2000;   // fixo no código: soma R$ 2.000 no valor de venda
const HORA_AVISO         = _envInt(process.env.HORA_AVISO, 9);
const MINUTO_AVISO       = _envInt(process.env.MINUTO_AVISO, 30);
const MAKE_WEBHOOK         = process.env.MAKE_WEBHOOK;
const MAKE_WEBHOOK_VENDIDO = process.env.MAKE_WEBHOOK_VENDIDO || MAKE_WEBHOOK;
const PORT     = process.env.PORT || 3000;
const BASE_URL = (process.env.RENDER_EXTERNAL_URL || process.env.EXTERNAL_BASE_URL || `http://localhost:${PORT}`).replace(/\/$/, '');

const DATA_DIR   = process.env.DATA_DIR || __dirname;
const SESSAO_DIR = path.join(DATA_DIR, 'sessao');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

if (!MAKE_WEBHOOK) console.warn('⚠️  MAKE_WEBHOOK não definido — o Instagram NÃO vai receber posts.');
console.log(`⚙️  ACRESCIMO=+R$${ACRESCIMO} | Aviso ${HORA_AVISO}h${String(MINUTO_AVISO).padStart(2, '0')} BRT | Origem="${GRUPO_ORIGEM_NOME}" | Destino="${GRUPO_DESTINO_NOME}"`);

const TEXTO_AVISO = `🚨 *REPASSE — REGRAS DA CASA* 🚨

📍 Todos os carros em *BH/MG*.
⚠️ *Sem garantia* — vendido no estado, com vícios aparentes ou ocultos. Por isso fica abaixo da Fipe.
🏢 *Só lojistas e investidores.*
💰 *Só à vista*, PIX ou TED *na minha conta*. Sem financiamento, consórcio ou troca.
📹 *Todo carro fechado eu faço chamada de vídeo com você.* Sem chamada, não sou eu — é golpe. *Não nos responsabilizamos por golpes.*
🚚 *Entrega:* BH em 1 a 2 dias úteis. Outros estados: com o parceiro de frete, por conta do comprador.
🔍 *Cautelar:* R$ 250, por conta do comprador.

Viu algum carro? *Me chama no privado.*
*Douglas Souza — Minas Brasil Repasse* 🚗`;

// Palavras que indicam redução de preço — esses NÃO vão pro Instagram (só pro grupo).
// Não colocar 'desconto': "aceita desconto" é argumento de venda, não redução.
const PALAVRAS_ABAIXOU = ['abaixou', 'abaixei', 'baixou', 'baixei', 'baixamos', 'reduzi', 'reduzido', 'nova oferta', 'novo valor', 'preço novo', 'valor novo'];

// =============================================
//  ESTADO (só o que o painel mostra)
// =============================================
const stats = {
    iniciadoEm: new Date().toISOString(),
    status: 'iniciando',
    reconexoes: 0,
    recebidas: 0,
    vistasOrigem: 0,      // tudo que chegou do grupo do Ronei (inclusive o que não deu pra ler)
    ilegiveis: 0,
    ignoradas: 0,         // chegaram, foram lidas, mas não eram anúncio (reação, enquete, etc.)
    ultimoIgnorado: null,
    ultimaVistaOrigem: null,
    reencaminhadas: 0,
    instagramOk: 0,
    instagramFalha: 0,
    ultimaMensagem: null,
    ultimoInstagram: null,
    ultimoAviso: null,
    ultimaConexao: null,
    ultimaDesconexao: null,
    erros: [],
    grupos: { origem: null, destino: null, aviso: null },
};

function logErro(contexto, mensagem) {
    const msg = String(mensagem);
    stats.erros.unshift({ hora: horaBR(), contexto, mensagem: msg.split('\n')[0].slice(0, 300) });
    if (stats.erros.length > 15) stats.erros.pop();
    console.error(`❌ [${contexto}] ${msg}`);
}
const horaBR = () => new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });

// =============================================
//  ARQUIVOS PERSISTENTES (disco do Render)
// =============================================
function lerJson(arquivo, padrao) {
    try { if (fs.existsSync(arquivo)) return JSON.parse(fs.readFileSync(arquivo, 'utf8')); }
    catch (e) {
        console.error(`Erro ao ler ${path.basename(arquivo)}:`, e.message);
        try { fs.renameSync(arquivo, arquivo + '.corrupt'); } catch {}
    }
    return padrao;
}
function gravarJson(arquivo, dado) {
    try {
        const tmp = arquivo + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(dado, null, 2));
        fs.renameSync(tmp, arquivo);
    }
    catch (e) { console.error(`Erro ao salvar ${path.basename(arquivo)}:`, e.message); }
}

// stanzaId da msg do Ronei → { postId, caption, hora }   (pra marcar VENDIDO no Instagram)
const ARQ_IG = path.join(DATA_DIR, 'instagram_posts.json');
const instagramPosts = new Map(Object.entries(lerJson(ARQ_IG, {})));
const salvarIG = () => gravarJson(ARQ_IG, Object.fromEntries(instagramPosts));

// stanzaId da msg do Ronei → { quoted, hora }   (pra responder "em cima" do anúncio no GRUPO 8)
const ARQ_G8 = path.join(DATA_DIR, 'posts_grupo8.json');
const postsGrupo8 = new Map(Object.entries(lerJson(ARQ_G8, {})));
const salvarG8 = () => gravarJson(ARQ_G8, Object.fromEntries(postsGrupo8));

// IDs dos grupos (conecta e já funciona, sem esperar a busca)
const ARQ_GRUPOS = path.join(DATA_DIR, 'grupos.json');
let grupos = lerJson(ARQ_GRUPOS, {});   // { origemId, destinoId, avisoId }

// IDs de mensagens já processadas → quando (o WhatsApp reentrega na reconexão).
// Guarda 48h no disco, pra sobreviver a reinício/deploy sem repetir carro.
const ARQ_MSGS = path.join(DATA_DIR, 'msgs_processadas.json');
const JANELA_DEDUP_MS = 48 * 60 * 60 * 1000;
const msgsProcessadas = new Map();
(() => {
    const d = lerJson(ARQ_MSGS, null);
    if (!d) return;
    if (Array.isArray(d.ids)) d.ids.forEach(id => id && msgsProcessadas.set(id, d.ts || Date.now()));   // formato antigo
    else Object.entries(d.vistos || {}).forEach(([id, ts]) => msgsProcessadas.set(id, ts));
})();
function marcarProcessada(id) {
    msgsProcessadas.set(id, Date.now());
    const limite = Date.now() - JANELA_DEDUP_MS;
    for (const [k, ts] of msgsProcessadas) { if (ts < limite || msgsProcessadas.size > 5000) msgsProcessadas.delete(k); else break; }
}
const salvarMsgs = () => gravarJson(ARQ_MSGS, { vistos: Object.fromEntries(msgsProcessadas) });
setInterval(salvarMsgs, 60 * 1000);

// Limpeza diária: tira registros com mais de 7 dias
setInterval(() => {
    const limite = Date.now() - 7 * 24 * 60 * 60 * 1000;
    for (const [mapa, salvar] of [[instagramPosts, salvarIG], [postsGrupo8, salvarG8]]) {
        let mudou = false;
        for (const [id, d] of mapa) if (new Date(d?.hora || 0).getTime() < limite) { mapa.delete(id); mudou = true; }
        if (mudou) salvar();
    }
}, 24 * 60 * 60 * 1000);

// A pasta sessao/ do Baileys cresce com o tempo. NUNCA apagar pre-key-* nem
// lid-mapping-*: são as chaves pra ler as mensagens (apagar fazia o bot ficar
// "surdo" pro grupo do Ronei). Só o cache device-list-* é descartável, e só é
// limpo se a pasta passar de 30.000 arquivos (o disco aguenta ~65.000).
function faxinaSessao() {
    let nomes;
    try { nomes = fs.readdirSync(SESSAO_DIR); } catch { return; }
    if (nomes.length < 30000) return;
    nomes.filter(n => n.startsWith('device-list-'))
        .map(n => { let mt = 0; try { mt = fs.statSync(path.join(SESSAO_DIR, n)).mtimeMs; } catch {} return { n, mt }; })
        .sort((a, b) => b.mt - a.mt)
        .slice(500)
        .forEach(({ n }) => { try { fs.unlinkSync(path.join(SESSAO_DIR, n)); } catch {} });
}
faxinaSessao();
setInterval(faxinaSessao, 6 * 60 * 60 * 1000);

// =============================================
//  PREÇO: soma o ACRESCIMO nos valores do anúncio
// =============================================
// Só mexe no valor de venda (a partir de R$ 10.000). Não mexe na Fipe, na quilometragem
// ("KM: 85.000", "120.000 km", "Rodou 120.000") nem em valores pequenos (IPVA, cautelar).
const VALOR_MINIMO = 10000;
const ANTES_KM  = /(km|quil[oô]metragem|rodou|rodad[oa]s?)\s*[:\-]?\s*$/i;
const DEPOIS_KM = /^\s*(mil\s*)?km\b/i;
function ajustarPrecos(texto) {
    return texto.replace(/(R\$\s?)?(\d{1,3}(?:\.\d{3})+|\d{1,3}(?:,\d{3})+|\d{5,7})(,\d{2})?(?![\d.,]*\d)/gi, (m, pre, v, cent, pos, str) => {
        if (!pre && /^\d+$/.test(v)) return m;                            // número solto sem R$ e sem ponto: não mexe
        if (!pre && (ANTES_KM.test(str.slice(0, pos)) || DEPOIS_KM.test(str.slice(pos + m.length)))) return m;
        // Valor da Fipe não se mexe: pula se a palavra mais próxima antes do número (na mesma linha) for "Fipe"
        const antes = str.slice(str.lastIndexOf('\n', pos) + 1, pos).toLowerCase();
        if (antes.lastIndexOf('fipe') > Math.max(antes.lastIndexOf('valor'), antes.lastIndexOf('preço'), antes.lastIndexOf('preco'), antes.lastIndexOf('venda'), antes.lastIndexOf('saída'), antes.lastIndexOf('saida'), antes.lastIndexOf('|'))) return m;
        const n = Number(v.replace(/[.,]/g, ''));
        if (!n || n < VALOR_MINIMO) return m;
        return (pre || '') + (n + ACRESCIMO).toLocaleString('pt-BR') + (cent || '');
    });
}

// =============================================
//  INSTAGRAM (via Make.com)
// =============================================
// O Make baixa a foto por uma URL deste próprio serviço (/img/<token>.jpg)
const imagensCache = new Map();   // token → { buffer, contentType, criadoEm }
setInterval(() => {
    const limite = Date.now() - 30 * 60 * 1000;
    for (const [t, d] of imagensCache) if (d.criadoEm < limite) imagensCache.delete(t);
}, 5 * 60 * 1000);

function urlDaMidia(buffer, contentType) {
    const token = Math.random().toString(36).slice(2) + Date.now().toString(36);
    imagensCache.set(token, { buffer, contentType, criadoEm: Date.now() });
    return `${BASE_URL}/img/${token}.jpg`;
}

// 1080x1080 com fundo desfocado da própria foto + nome da marca embaixo
async function prepararImagem(buffer) {
    try {
        const fundo = await sharp(buffer).resize(1080, 1080, { fit: 'cover' }).blur(28).modulate({ brightness: 0.55 }).jpeg({ quality: 80 }).toBuffer();
        const frente = await sharp(buffer).resize(1080, 1080, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toBuffer();
        const marca = Buffer.from(`<svg width="1080" height="1080" xmlns="http://www.w3.org/2000/svg">
            <defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stop-color="black" stop-opacity="0"/><stop offset="100%" stop-color="black" stop-opacity="0.72"/>
            </linearGradient></defs>
            <rect x="0" y="860" width="1080" height="220" fill="url(#g)"/>
            <text x="540" y="1040" font-family="Arial Black, Arial, sans-serif" font-size="40" font-weight="900"
                  fill="white" text-anchor="middle" letter-spacing="3">MINAS BRASIL REPASSE</text></svg>`);
        return await sharp(fundo).composite([{ input: frente }, { input: marca }]).jpeg({ quality: 95 }).toBuffer();
    } catch (e) {
        logErro('Imagem', e.message);
        return buffer;
    }
}

function legendaInstagram(texto) {
    return `🚗 MINAS BRASIL REPASSE

${texto.trim().slice(0, 1900)}

━━━━━━━━━━━━━━━━━━
💬 Consulte disponibilidade!
━━━━━━━━━━━━━━━━━━

.
.
.
#repasse #repasseminasbrasil #carrosbh #veiculosbh #seminovos #automoveis #carrosusados #minasbrasil #repassebh #comprarcarro #vendercarro #carrosminasgerais #bh`;
}

// Mesmo anúncio repostado pelo Ronei nos últimos 3 dias? Então não posta de novo no Instagram.
const normalizar = s => s.toLowerCase().replace(/\s+/g, ' ').trim();
function jaPostadoRecente(legenda) {
    const alvo = normalizar(legenda);
    const limite = Date.now() - 3 * 24 * 60 * 60 * 1000;
    for (const d of instagramPosts.values()) {
        if (d && d.caption && new Date(d.hora || 0).getTime() >= limite && normalizar(d.caption) === alvo) return true;
    }
    return false;
}

async function postarInstagram(buffer, legenda, stanzaId, tipo, tentativa = 1) {
    if (!MAKE_WEBHOOK) return;
    try {
        const url = urlDaMidia(buffer, tipo === 'video' ? 'video/mp4' : 'image/jpeg');
        const payload = tipo === 'video'
            ? { action: 'post_video', caption: legenda, videoUrl: url, stanzaId }
            : { action: 'post',       caption: legenda, imageUrl: url, stanzaId };
        const res = await axios.post(MAKE_WEBHOOK, payload, { timeout: 60000 });

        const postId = res.data?.postId || res.data?.id || null;   // normalmente chega depois, em /webhook-instagram-id
        instagramPosts.set(stanzaId, { postId, caption: legenda, hora: new Date().toISOString() });
        salvarIG();
        stats.instagramOk++;
        stats.ultimoInstagram = `${horaBR()} — ${legenda.split('\n').find(l => l.trim() && !/MINAS BRASIL REPASSE/.test(l)) || ''}`.slice(0, 90);
        console.log('📸 Enviado pro Instagram');
    } catch (e) {
        const espera = e.response?.status === 429 ? tentativa * 90000 : tentativa * 30000;
        if (tentativa < 3) {
            console.log(`🔁 Instagram falhou (${e.message}) — tentando de novo em ${espera / 1000}s`);
            setTimeout(() => postarInstagram(buffer, legenda, stanzaId, tipo, tentativa + 1), espera);
        } else {
            stats.instagramFalha++;
            logErro('Instagram', `Falhou 3x: ${e.message}`);
        }
    }
}

async function marcarVendidoInstagram(stanzaId, tentativa = 1) {
    const d = instagramPosts.get(stanzaId);
    if (!d || !d.postId || !MAKE_WEBHOOK_VENDIDO) return;
    try {
        await axios.post(MAKE_WEBHOOK_VENDIDO, { action: 'vendido', postId: d.postId, caption: d.caption }, { timeout: 15000 });
        instagramPosts.delete(stanzaId);
        salvarIG();
        console.log(`🏷️  VENDIDO marcado no Instagram (${d.postId})`);
    } catch (e) {
        if (tentativa < 3) setTimeout(() => marcarVendidoInstagram(stanzaId, tentativa + 1), 15000 * tentativa);
        else logErro('Instagram/Vendido', e.message);
    }
}

// =============================================
//  AVISO DIÁRIO (regras da casa)
// =============================================
let timerAviso = null;
function agendarAviso() {
    if (timerAviso) clearTimeout(timerAviso);
    const agora = new Date();
    const nowSP = new Date(agora.toLocaleString('en-US', { timeZone: 'America/Sao_Paulo', hour12: false }));
    const alvo  = new Date(nowSP);
    alvo.setHours(HORA_AVISO, MINUTO_AVISO, 0, 0);
    if (alvo <= nowSP) alvo.setDate(alvo.getDate() + 1);
    const ms = alvo.getTime() - nowSP.getTime();

    timerAviso = setTimeout(async () => {
        timerAviso = null;
        try {
            if (sockAtual?.user && grupos.avisoId) {
                await sockAtual.sendMessage(grupos.avisoId, { text: TEXTO_AVISO });
                stats.ultimoAviso = horaBR();
                console.log('📢 Aviso diário enviado');
            } else {
                logErro('Aviso', 'Bot desconectado na hora do aviso — pulado hoje');
            }
        } catch (e) { logErro('Aviso', e.message); }
        agendarAviso();
    }, ms);
}

// =============================================
//  WHATSAPP
// =============================================
let sockAtual = null;
let ultimoQR = null;
let conectando = false;
let geracao = 0;
let falhasSeguidas = 0;

function apagarSessao() {
    try { for (const f of fs.readdirSync(SESSAO_DIR)) { try { fs.unlinkSync(path.join(SESSAO_DIR, f)); } catch {} } } catch {}
    logErro('Conexão', 'Sessão apagada — escaneie o novo QR na página /qr');
}

async function buscarGrupos(sock, minhaGeracao) {
    if (minhaGeracao !== geracao) return;
    try {
        const todos = await Promise.race([
            sock.groupFetchAllParticipating(),
            new Promise((_, rej) => setTimeout(() => rej(new Error('timeout 30s buscando grupos')), 30000)),
        ]);
        const achar = nome => Object.entries(todos).find(([, g]) => g.subject.trim().toLowerCase() === nome.toLowerCase())
                          || Object.entries(todos).find(([, g]) => g.subject.toLowerCase().includes(nome.toLowerCase()));
        const o = achar(GRUPO_ORIGEM_NOME), d = achar(GRUPO_DESTINO_NOME), a = achar(GRUPO_AVISO_NOME);
        stats.grupos = { origem: o?.[1].subject || null, destino: d?.[1].subject || null, aviso: a?.[1].subject || null };
        grupos = { origemId: o?.[0] || grupos.origemId, destinoId: d?.[0] || grupos.destinoId, avisoId: a?.[0] || grupos.avisoId };
        gravarJson(ARQ_GRUPOS, grupos);
        if (!o) logErro('Grupos', `Grupo de origem não encontrado: "${GRUPO_ORIGEM_NOME}"`);
        if (!d) logErro('Grupos', `Grupo destino não encontrado: "${GRUPO_DESTINO_NOME}"`);
        console.log(`👥 Grupos: origem=${stats.grupos.origem} | destino=${stats.grupos.destino} | aviso=${stats.grupos.aviso}`);
    } catch (e) {
        logErro('Grupos', e.message);
        setTimeout(() => buscarGrupos(sock, minhaGeracao), 15000);
    }
}

async function baixarMidia(msgObj, sock) {
    return Promise.race([
        downloadMediaMessage(msgObj, 'buffer', {}, { logger: pino({ level: 'silent' }), reuploadRequest: sock.updateMediaMessage }),
        new Promise((_, rej) => setTimeout(() => rej(new Error('download da mídia passou de 60s')), 60000)),
    ]);
}

// Envia ao grupo destino com até 3 tentativas + backoff crescente.
// Lança exceção se tudo falhar — o caller NÃO marca a mensagem como processada,
// deixando o carro disponível para retentativa na próxima reconexão.
async function enviarAoGrupo8(sock, destino, payload, preview) {
    let ultimo;
    for (let t = 1; t <= 3; t++) {
        try { return await sock.sendMessage(destino, payload); }
        catch (e) {
            ultimo = e;
            if (t < 3) {
                logErro('Envio/Retry', `tentativa ${t}/3: ${e.message}`);
                await new Promise(r => setTimeout(r, 4000 * t));
            }
        }
    }
    logErro('Envio/Falha', `⚠️ CARRO NÃO ENVIADO AO GRUPO 8 (3x): "${String(preview).slice(0, 80)}"`);
    throw ultimo;
}

async function iniciarBot() {
    // Nunca abre uma 2ª conexão com o mesmo WhatsApp (dá conflito e derruba as duas)
    if (conectando || stats.status === 'conectado' || encerrando) return;
    conectando = true;
    const minhaGeracao = ++geracao;
    if (sockAtual) { try { sockAtual.end(undefined); } catch {} sockAtual = null; }

    let sock;
    try {
        const { state, saveCreds } = await useMultiFileAuthState(SESSAO_DIR);
        sock = makeWASocket({ auth: state, logger: pino({ level: 'silent' }), printQRInTerminal: false, keepAliveIntervalMs: 10000 });
        sock.ev.on('creds.update', saveCreds);
    } catch (e) {
        logErro('Boot', e.message);
        conectando = false;
        setTimeout(iniciarBot, 5000);
        return;
    }
    sockAtual = sock;

    // Se em 2 min não abrir nem pedir QR, o socket travou: recomeça.
    const travado = setTimeout(() => {
        if (minhaGeracao !== geracao || stats.status === 'conectado' || ultimoQR) return;
        logErro('Conexão', 'Sem resposta do WhatsApp em 2 min — reiniciando conexão');
        try { sock.end(new Error('timeout')); } catch {}
    }, 2 * 60 * 1000);

    sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
        if (minhaGeracao !== geracao) return;
        if (qr) {
            ultimoQR = qr;
            stats.status = 'aguardando_qr';
            console.log('📱 Escaneie o QR em /qr');
        }
        if (connection === 'open') {
            clearTimeout(travado);
            ultimoQR = null;
            conectando = false;
            falhasSeguidas = 0;
            stats.status = 'conectado';
            stats.ultimaConexao = new Date().toISOString();
            console.log('✅ Conectado ao WhatsApp');
            setTimeout(() => buscarGrupos(sock, minhaGeracao), 3000);
            agendarAviso();
        }
        if (connection === 'close') {
            clearTimeout(travado);
            if (encerrando) return;
            conectando = false;
            sockAtual = null;
            stats.status = 'desconectado';
            stats.ultimaDesconexao = new Date().toISOString();
            const codigo = lastDisconnect?.error?.output?.statusCode;

            if (codigo === DisconnectReason.loggedOut) {
                // WhatsApp desconectou o aparelho: precisa de QR novo
                apagarSessao();
                falhasSeguidas = 0;
                setTimeout(iniciarBot, 3 * 60 * 1000);   // espera 3 min (evita bloqueio 405 por excesso de tentativas)
                return;
            }
            stats.reconexoes++;
            falhasSeguidas++;
            if (falhasSeguidas >= 15) {
                // 15 quedas seguidas sem conseguir conectar = sessão morta
                apagarSessao();
                falhasSeguidas = 0;
                setTimeout(iniciarBot, 3 * 60 * 1000);
                return;
            }
            const espera = Math.min(8000 * falhasSeguidas, 60000);
            console.log(`🔌 Caiu (código ${codigo}). Reconectando em ${espera / 1000}s...`);
            if (falhasSeguidas > 1) logErro('Conexão', `Caiu (código ${codigo}) — ${falhasSeguidas}ª tentativa seguida`);
            setTimeout(iniciarBot, espera);
        }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
        // 'notify' = mensagem ao vivo. 'append' = mensagem que ficou na fila do WhatsApp
        // enquanto o bot estava reconectando/reiniciando (o Baileys entrega com offline=true).
        // As do grupo do Ronei com até 24h também são processadas — senão o carro some.
        if (type !== 'notify') {
            if (type !== 'append') return;
            messages = messages.filter(x => x.key?.remoteJid === grupos.origemId && !x.key?.fromMe
                && Number(x.messageTimestamp || 0) * 1000 > Date.now() - 24 * 60 * 60 * 1000);
            if (!messages.length) return;
            console.log(`ℹ️ ${messages.length} msg(s) do Ronei entregues depois da reconexão — processando`);
        }
        for (const msg of messages) {
            const id = msg.key?.id;
            if (!id || msgsProcessadas.has(id) || postsGrupo8.has(id)) continue;   // já tratada / já foi pro Grupo 8
            try {
                const tratada = await processarMensagem(sock, msg);
                // Só marca quando terminou de verdade. Mensagem ilegível NÃO é marcada:
                // o WhatsApp reenvia com o MESMO id quando consegue decifrar.
                if (tratada) marcarProcessada(id);
            } catch (e) {
                logErro('Mensagem', e.message);
            }
        }
    });
}

// Tipos que chegam do grupo mas não são anúncio
const TIPOS_IGNORADOS = new Set(['protocolMessage', 'reactionMessage', 'pollUpdateMessage', 'pollCreationMessage',
    'pollCreationMessageV3', 'stickerMessage', 'audioMessage', 'ptvMessage', 'keepInChatMessage', 'pinInChatMessage']);

// Retorna true quando a mensagem foi tratada (enviada, ou ignorada de propósito).
async function processarMensagem(sock, msg) {
    const id = msg.key.id;
    if (msg.key.fromMe) return true;
    if (!grupos.origemId || msg.key.remoteJid !== grupos.origemId) return true;

    stats.vistasOrigem++;
    stats.ultimaVistaOrigem = horaBR();
    if (!msg.message) {
        // Chegou mas não deu pra decifrar. O Baileys já pede o reenvio; quando vier, processa.
        stats.ilegiveis++;
        logErro('Mensagem', `Mensagem do Ronei chegou ilegível — aguardando o WhatsApp reenviar (${(msg.messageStubParameters || []).join(' ').slice(0, 80)})`);
        return false;
    }

    // Usa as funções do próprio Baileys: tira embrulho (temporária, visualização única...)
    // e acha o tipo IGNORANDO a chave de criptografia do grupo (senderKeyDistributionMessage),
    // que vem grudada no 1º anúncio depois que alguém entra/sai do grupo.
    msg.message = normalizeMessageContent(msg.message);
    const tipo = getContentType(msg.message);
    if (!tipo || TIPOS_IGNORADOS.has(tipo)) {
        stats.ignoradas++;
        stats.ultimoIgnorado = `${horaBR()} — ${tipo || 'só chave de criptografia'}`;
        return true;
    }

    if (!grupos.destinoId) { logErro('Mensagem', 'Grupo destino ainda não encontrado — anúncio NÃO enviado'); return false; }
    const destino = grupos.destinoId;
    const m = msg.message;
    const texto = m.conversation || m.extendedTextMessage?.text || m.imageMessage?.caption
               || m.videoMessage?.caption || m.documentMessage?.caption || '';

    stats.recebidas++;
    stats.ultimaMensagem = `${horaBR()} — ${texto.slice(0, 50) || '(foto sem legenda)'}`;

    // ── VENDIDO / RESERVADO ─────────────────────────────────────────────
    const lower = texto.toLowerCase();
    const isVendido   = /\bvendido\b/.test(lower)   && !/(não|nao)\s+(?:\S+\s+){0,3}vendido\b/.test(lower);
    const isReservado = /\breservado\b/.test(lower) && !/(não|nao)\s+(?:\S+\s+){0,3}reservado\b/.test(lower);

    const ctx = m.extendedTextMessage?.contextInfo || m.imageMessage?.contextInfo || m.videoMessage?.contextInfo;
    const citado = ctx?.stanzaId;

    // Guard: só processa como VENDIDO/RESERVADO se houver citação OU texto curto.
    // Evita falso positivo em anúncios com "vendido" na descrição ("Nunca vendido antes", "jamais reservado").
    if ((isVendido || isReservado) && (citado || texto.trim().length < 40)) {
        const status = isVendido ? '🚫 *VENDIDO*' : '⏳ *RESERVADO*';
        const resto = texto.replace(/vendido|reservado/gi, '').trim();
        const legenda = resto ? `${status}\n${resto}` : status;

        const ref = citado && postsGrupo8.get(citado);
        if (ref?.quoted) {
            // Responde em cima do anúncio que já está no GRUPO 8 (sem repetir a foto)
            await sock.sendMessage(destino, { text: legenda }, { quoted: ref.quoted });
        } else if (m.imageMessage || m.videoMessage) {
            const t = m.imageMessage ? 'image' : 'video';
            await sock.sendMessage(destino, { [t]: await baixarMidia(msg, sock), mimetype: m[t + 'Message'].mimetype, caption: legenda });
        } else if (ctx?.quotedMessage?.imageMessage || ctx?.quotedMessage?.videoMessage) {
            // Anúncio antigo (antes deste registro): reenvia a foto citada com o status
            const q = ctx.quotedMessage;
            const t = q.imageMessage ? 'image' : 'video';
            const buffer = await baixarMidia({ key: { id: citado, remoteJid: msg.key.remoteJid, fromMe: false }, message: q }, sock);
            await sock.sendMessage(destino, { [t]: buffer, mimetype: q[t + 'Message'].mimetype, caption: legenda });
        } else {
            await sock.sendMessage(destino, { text: legenda });
        }
        stats.reencaminhadas++;
        if (isVendido && citado) marcarVendidoInstagram(citado);
        console.log(`🏷️  ${status} reencaminhado`);
        return true;
    }

    // ── ANÚNCIO NORMAL ──────────────────────────────────────────────────
    const textoAjustado = ajustarPrecos(texto);
    const tipoMidia = m.imageMessage ? 'image' : m.videoMessage ? 'video' : m.documentMessage ? 'document' : null;

    let enviada;
    let buffer = null;
    if (tipoMidia) {
        buffer = await baixarMidia(msg, sock);
        const payload = { [tipoMidia]: buffer, mimetype: m[tipoMidia + 'Message']?.mimetype || 'image/jpeg', caption: textoAjustado };
        if (tipoMidia === 'document') payload.fileName = m.documentMessage?.fileName || 'documento';
        enviada = await enviarAoGrupo8(sock, destino, payload, textoAjustado || tipoMidia);
    } else if (textoAjustado.trim()) {
        enviada = await enviarAoGrupo8(sock, destino, { text: textoAjustado }, textoAjustado);
    } else {
        return true;
    }
    stats.reencaminhadas++;
    if (enviada?.key) {
        postsGrupo8.set(id, { quoted: { key: enviada.key, message: { conversation: (textoAjustado || '🚗').slice(0, 700) } }, hora: new Date().toISOString() });
        salvarG8();
    }
    console.log(`📨 Reencaminhado: "${texto.slice(0, 60)}"`);

    // Instagram: só foto/vídeo COM legenda (as outras fotos do álbum vão só pro grupo),
    // e nada de redução de preço nem do mesmo anúncio repetido.
    if ((tipoMidia === 'image' || tipoMidia === 'video') && textoAjustado.trim()) {
        if (PALAVRAS_ABAIXOU.some(p => lower.includes(p))) {
            console.log('💲 Redução de preço — fica só no grupo');
            return true;
        }
        const legendaIG = legendaInstagram(textoAjustado);
        if (jaPostadoRecente(legendaIG)) {
            console.log('🔁 Anúncio repetido — já está no Instagram');
            return true;
        }
        const midiaIG = tipoMidia === 'image' ? await prepararImagem(buffer) : buffer;
        postarInstagram(midiaIG, legendaIG, id, tipoMidia);
    }
    return true;
}

// =============================================
//  SERVIDOR WEB: painel, QR, imagens pro Make e retorno do Make
// =============================================
function painel() {
    const s = Math.floor((Date.now() - new Date(stats.iniciadoEm)) / 1000);
    const cor = stats.status === 'conectado' ? '#00ff88' : stats.status === 'desconectado' ? '#ff4444' : '#ffaa00';
    const g = n => n ? `<b style="color:#00ff88">${esc(n)} ✅</b>` : '<b style="color:#ff4444">NÃO ENCONTRADO ❌</b>';
    const erros = stats.erros.length
        ? stats.erros.map(e => `<li><b>${esc(e.hora)}</b> [${esc(e.contexto)}] ${esc(e.mensagem)}</li>`).join('')
        : '<li style="color:#00ff88">Nenhum erro ✅</li>';
    const card = (n, l) => `<div class="c"><div class="n">${n}</div><div class="l">${l}</div></div>`;
    return `<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="30">
<style>body{font-family:Arial,sans-serif;padding:16px;background:#1a1a2e;color:#eee;margin:0}h1{color:#00d4ff;font-size:20px}
.s{display:inline-block;padding:4px 12px;border-radius:16px;font-weight:bold;color:#000}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:10px;margin:16px 0}
.c{background:#16213e;border-radius:10px;padding:12px;text-align:center}.n{font-size:28px;font-weight:bold;color:#00d4ff}.l{font-size:12px;color:#888}
ul{background:#16213e;border-radius:8px;padding:10px 10px 10px 26px}li{font-size:13px;margin:3px 0;color:#ccc}h2{font-size:15px;color:#aaa}a{color:#00d4ff}</style></head><body>
<h1>🤖 Minas Brasil Repasse</h1>
<p><span class="s" style="background:${cor}">${stats.status.toUpperCase()}</span> · no ar há ${Math.floor(s / 3600)}h${Math.floor(s % 3600 / 60)}m · reconexões: ${stats.reconexoes}${stats.status === 'aguardando_qr' ? ' · <a href="/qr">escanear QR</a>' : ''}</p>
<div class="grid">${card(stats.vistasOrigem, '👀 Chegaram do Ronei')}${card(stats.ilegiveis, '🔒 Não deu pra ler')}${card(stats.ignoradas, '➖ Ignoradas (reação etc.)')}${card(stats.recebidas, '📨 Recebidas')}${card(stats.reencaminhadas, '📤 Enviadas no Grupo 8')}${card(stats.instagramOk, '📸 Instagram')}${card(stats.instagramFalha, '❌ Falhas Instagram')}</div>
<h2>Grupos</h2><ul><li>📥 Origem: ${g(stats.grupos.origem)}</li><li>📤 Destino: ${g(stats.grupos.destino)}</li><li>📢 Aviso: ${g(stats.grupos.aviso)}</li></ul>
<h2>Última atividade</h2><ul><li>👀 Última coisa do grupo do Ronei: ${esc(stats.ultimaVistaOrigem || 'nada ainda')}</li><li>💬 ${esc(stats.ultimaMensagem || 'nenhuma mensagem ainda')}</li><li>➖ Última ignorada: ${esc(stats.ultimoIgnorado || 'nenhuma')}</li><li>📸 ${esc(stats.ultimoInstagram || 'nenhum post ainda')}</li><li>📢 Aviso: ${esc(stats.ultimoAviso || 'ainda não enviado desde que ligou')}</li></ul>
<h2>Erros</h2><ul>${erros}</ul></body></html>`;
}
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

http.createServer(async (req, res) => {
    try {
        const rota = (req.url || '/').split('?')[0];

        // Foto/vídeo pro Make.com baixar
        if (rota.startsWith('/img/')) {
            const d = imagensCache.get(rota.slice(5).replace(/\.jpg$/i, ''));
            if (!d) { res.writeHead(404); return res.end('expirada'); }
            res.writeHead(200, { 'Content-Type': d.contentType });
            return res.end(d.buffer);
        }

        // Make.com avisa o postId do Instagram: POST { stanzaId, postId }
        if (req.method === 'POST' && rota === '/webhook-instagram-id') {
            let body = '';
            req.on('data', c => { body += c; if (body.length > 65536) req.destroy(); });
            req.on('end', () => {
                try {
                    const { stanzaId, postId } = JSON.parse(body);
                    if (!stanzaId || !postId) throw new Error('stanzaId e postId são obrigatórios');
                    const d = instagramPosts.get(stanzaId) || { caption: '', hora: new Date().toISOString() };
                    d.postId = postId;
                    instagramPosts.set(stanzaId, d);
                    salvarIG();
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end('{"ok":true}');
                } catch (e) {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ erro: e.message }));
                }
            });
            return;
        }

        // Health check do Render (só dá erro se ficar desconectado mais de 3 min)
        if (rota === '/health') {
            const fora = stats.status !== 'conectado' && stats.ultimaDesconexao ? Date.now() - new Date(stats.ultimaDesconexao) : 0;
            res.writeHead(fora < 3 * 60 * 1000 ? 200 : 503, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ status: stats.status, vistasOrigem: stats.vistasOrigem, ilegiveis: stats.ilegiveis, recebidas: stats.recebidas, reencaminhadas: stats.reencaminhadas, instagramOk: stats.instagramOk, instagramFalha: stats.instagramFalha, grupos: stats.grupos }));
        }

        if (rota === '/qr') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            if (!ultimoQR) return res.end(`<html><head><meta charset="utf-8"><meta http-equiv="refresh" content="5"></head><body style="background:#1a1a2e;color:#eee;font-family:Arial;text-align:center;padding:50px"><h2>Sem QR no momento</h2><p>Status: ${esc(stats.status)}</p><a href="/" style="color:#00d4ff">voltar</a></body></html>`);
            const img = await QRCode.toDataURL(ultimoQR);
            return res.end(`<html><head><meta charset="utf-8"><meta http-equiv="refresh" content="10"></head><body style="background:#1a1a2e;color:#eee;font-family:Arial;text-align:center;padding:40px"><h2>📱 Escaneie com o WhatsApp do bot</h2><img src="${img}" style="background:#fff;padding:10px;border-radius:8px"/></body></html>`);
        }

        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(painel());
    } catch (e) {
        logErro('HTTP', e.message);
        if (!res.headersSent) res.writeHead(500);
        try { res.end('erro'); } catch {}
    }
}).listen(PORT, () => console.log(`🌐 Painel na porta ${PORT}`));

// Se ficou desconectado sem nenhuma reconexão em andamento, religa.
setInterval(() => {
    if (stats.status !== 'conectado' && stats.status !== 'aguardando_qr' && !conectando) iniciarBot();
}, 5 * 60 * 1000);

// =============================================
//  DESLIGAMENTO (deploy no Render manda SIGTERM)
// =============================================
let encerrando = false;
process.on('SIGTERM', () => {
    if (encerrando) return;
    encerrando = true;
    console.log('📴 Desligando...');
    try { sockAtual?.end(undefined); } catch {}
    salvarMsgs(); salvarIG(); salvarG8();
    setTimeout(() => process.exit(0), 2000);
});
process.on('uncaughtException', e => { salvarMsgs(); logErro('Processo', e.stack || e.message); });
process.on('unhandledRejection', e => logErro('Processo', e instanceof Error ? e.stack || e.message : String(e)));

iniciarBot();
