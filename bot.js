require('dotenv').config();

// Suprimir logs internos do Baileys (Signal protocol session noise)
const _warn = console.warn.bind(console);
const _BAILEYS_RE = /Closing open session|Closing session:|SessionEntry|_chains|chainKey|registrationId|currentRatchet|ephemeralKeyPair|rootKey|indexInfo|baseKey|remoteIdentityKey/;
console.warn = (...a) => { if (!a.some(x => _BAILEYS_RE.test(String(x)))) _warn(...a); };

const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, downloadMediaMessage } = require('@whiskeysockets/baileys');
const qrcode = require('qrcode-terminal');
const QRCode = require('qrcode');
const pino = require('pino');
const http = require('http');
const sharp = require('sharp');
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const adsMeta = require('./ads-meta');   // motor de disparo de anuncios (Marketing API)

// =============================================
//  SISTEMA DE MONITORAMENTO E AUTO-REPARO
// =============================================
const stats = {
    iniciadoEm: new Date().toISOString(),
    mensagensRecebidas: 0,
    mensagensReencaminhadas: 0,
    instagramPostado: 0,
    instagramFalha: 0,
    anunciosAbaixouPreco: 0,
    diaAnunciosAbaixouPreco: 0,
    erros: [],
    ultimaMensagem: null,
    ultimaMensagemEm: null,
    ultimoInstagram: null,
    ultimoAvisoMatinal: null,
    reconexoes: 0,
    status: 'iniciando',
    ultimaConexao: null,
    ultimaDesconexao: null,
    // contadores diários — resetam à meia-noite
    diaPostado: 0,
    diaFalha: 0,
    diaReencaminhadas: 0,
    filaRetry: [],
    // grupos encontrados na última busca (null = não encontrado ainda)
    grupos: { origemNome: null, destinoNome: null, avisoNome: null },
};

function registrarErro(contexto, mensagem) {
    const msgStr = String(mensagem);
    const msgPainel = msgStr.split('\n')[0].slice(0, 400); // primeira linha, máx 400 chars para o painel
    const entrada = { hora: new Date().toLocaleTimeString('pt-BR'), contexto, mensagem: msgPainel };
    stats.erros.unshift(entrada);
    if (stats.erros.length > 20) stats.erros.pop();
    console.error(`❌ [${contexto}] ${msgStr}`);
}

function registrarSucesso(contexto, mensagem) {
    console.log(`✅ [${contexto}] ${mensagem}`);
}

function escapeHtml(str) {
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

// =============================================
//  CACHE DE IMAGENS (qualidade máxima, sem Imgur)
// =============================================
// Armazena imagens em memória e as serve via URL própria
const imagensCache = new Map(); // token → { buffer, criadoEm }

// Limpa imagens com mais de 30 minutos
setInterval(() => {
    const agora = Date.now();
    for (const [token, data] of imagensCache.entries()) {
        if (agora - data.criadoEm > 30 * 60 * 1000) imagensCache.delete(token);
    }
}, 5 * 60 * 1000);

// Log diário de postagens + reset dos contadores à meia-noite BRT
function agendarLogDiario() {
    const agora   = new Date();
    const nowSP   = new Date(agora.toLocaleString('en-US', { timeZone: 'America/Sao_Paulo', hour12: false }));
    const amanhaSP = new Date(nowSP);
    amanhaSP.setHours(0, 0, 0, 0);
    amanhaSP.setDate(amanhaSP.getDate() + 1);
    const offsetMs   = agora - nowSP; // diferença UTC vs pseudo-local SP
    const msAteAmanha = (amanhaSP.getTime() + offsetMs) - agora.getTime();

    setTimeout(() => {
        console.log(
            `📊 [RESUMO DO DIA ${new Date().toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' })}] ` +
            `Reencaminhadas: ${stats.diaReencaminhadas} | ` +
            `Instagram OK: ${stats.diaPostado} | ` +
            `Falhas: ${stats.diaFalha} | ` +
            `Filtrados (baixou preço): ${stats.diaAnunciosAbaixouPreco}`
        );
        stats.diaPostado = 0;
        stats.diaFalha = 0;
        stats.diaReencaminhadas = 0;
        stats.diaAnunciosAbaixouPreco = 0;
        agendarLogDiario(); // reagenda para a próxima meia-noite
    }, msAteAmanha);
}
agendarLogDiario();

// Limpa instagramPosts com mais de 7 dias (veículos já vendidos não precisam ficar em memória)
setInterval(() => {
    const limite = Date.now() - 7 * 24 * 60 * 60 * 1000;
    let removidos = 0;
    for (const [id, dado] of instagramPosts.entries()) {
        if (!dado || new Date(dado.hora || 0).getTime() < limite) {
            instagramPosts.delete(id);
            removidos++;
        }
    }
    if (removidos > 0) {
        console.log(`🧹 instagramPosts: ${removidos} entradas antigas removidas`);
        salvarInstagramPosts();
    }
}, 24 * 60 * 60 * 1000);

// URL base para servir imagens ao Make.com — precisa ser acessível externamente.
// Render.com define RENDER_EXTERNAL_URL automaticamente.
// Outros hosts: defina EXTERNAL_BASE_URL nas variáveis de ambiente.
const _BASE_URL_EXTERNA = (
    process.env.RENDER_EXTERNAL_URL ||
    process.env.EXTERNAL_BASE_URL ||
    null
);
if (!_BASE_URL_EXTERNA) {
    console.warn(
        '⚠️  RENDER_EXTERNAL_URL e EXTERNAL_BASE_URL não definidos — ' +
        'URLs de imagem usarão localhost e Make.com NÃO conseguirá baixar as imagens. ' +
        'Configure EXTERNAL_BASE_URL com a URL pública deste serviço.'
    );
}

function gerarUrlImagem(buffer, contentType = 'image/jpeg') {
    const token = Math.random().toString(36).slice(2) + Date.now().toString(36);
    imagensCache.set(token, { buffer, criadoEm: Date.now(), contentType });
    const baseUrl = (_BASE_URL_EXTERNA || `http://localhost:${process.env.PORT || 3000}`).replace(/\/$/, '');
    return { token, url: `${baseUrl}/img/${token}.jpg` };
}

// Helpers de diagnóstico de disco (usados na rota /disco)
function fmtBytes(b) {
    if (b < 1024) return b + ' B';
    if (b < 1048576) return (b / 1024).toFixed(1) + ' KB';
    if (b < 1073741824) return (b / 1048576).toFixed(1) + ' MB';
    return (b / 1073741824).toFixed(2) + ' GB';
}

function tamanhoPasta(dir, _depth = 0) {
    let bytes = 0, arquivos = 0;
    if (_depth > 15) return { bytes, arquivos }; // evita loop infinito em symlinks circulares
    try {
        for (const nome of fs.readdirSync(dir)) {
            const p = path.join(dir, nome);
            let st;
            try { st = fs.statSync(p); } catch { continue; }
            if (st.isDirectory()) {
                const sub = tamanhoPasta(p, _depth + 1);
                bytes += sub.bytes; arquivos += sub.arquivos;
            } else {
                bytes += st.size; arquivos += 1;
            }
        }
    } catch {}
    return { bytes, arquivos };
}

// Limpa arquivos regeneráveis e volumosos da pasta de sessão do Baileys.
// Estes tipos se acumulam às dezenas de milhares e esgotam os inodes do disco → ENOSPC:
//   • lid-mapping-* → mapeamento LID↔número (o WhatsApp reenvia conforme as mensagens)
//   • pre-key-*     → chaves pré-geradas (o WhatsApp gera novas continuamente)
//   • device-list-* → cache de aparelhos por número (reconsultado quando preciso)
// Mantém os `manter` mais recentes de cada tipo. NUNCA toca em creds.json, session-*,
// sender-key-*, identity-key-* ou app-state-* — então NÃO desconecta o WhatsApp.
function limparSessaoAntiga(manter = 500) {
    const sessaoDir = path.join(DATA_DIR, 'sessao');
    const resultado = {};
    if (!fs.existsSync(sessaoDir)) return resultado;
    let nomes;
    try { nomes = fs.readdirSync(sessaoDir); } catch { return resultado; }
    for (const prefixo of ['lid-mapping-', 'pre-key-', 'device-list-']) {
        const doTipo = nomes.filter(n => n.startsWith(prefixo));
        const ordenadas = doTipo.map(n => {
            let mt = 0; try { mt = fs.statSync(path.join(sessaoDir, n)).mtimeMs; } catch {}
            return { n, mt };
        }).sort((a, b) => b.mt - a.mt); // mais recentes primeiro
        let apagados = 0;
        for (const { n } of ordenadas.slice(manter)) {
            try { fs.unlinkSync(path.join(sessaoDir, n)); apagados++; } catch {}
        }
        resultado[prefixo] = { total: doTipo.length, mantidas: Math.min(manter, doTipo.length), apagados };
    }
    return resultado;
}

// A rotina de faxina (boot + preventiva por limiar + piso de 6h + alerta) fica logo
// abaixo, depois que DATA_DIR é definido — ver "PROTEÇÃO CONTRA DISCO ENTUPIDO".

// =============================================
//  MAPA DE POSTS DO INSTAGRAM (para marcar VENDIDO)
// =============================================
// Diretório persistente: DATA_DIR aponta para o disco do Render; fallback = pasta do projeto
const DATA_DIR = process.env.DATA_DIR || __dirname;
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

// =============================================
//  PROTEÇÃO CONTRA DISCO ENTUPIDO (inodes) — defesa em camadas
// =============================================
// O disco do Render tem teto de ~65.536 arquivos (inodes). A pasta sessao/ do
// Baileys acumula lid-mapping/pre-key/device-list às dezenas de milhares e, ao
// estourar, o bot para de gravar (ENOSPC) e trava TUDO (nem GRUPO 8, nem IG).
// Não confiar num único timer — camadas independentes:
//   1) Faxina no BOOT: roda toda vez que o processo sobe. Cobre o pior caso —
//      reinícios frequentes (justamente quando o disco enche), quando o timer de
//      6h reiniciava do zero e nunca chegava a disparar.
//   2) Verificação a cada 30 min: conta os arquivos (barato) e, se passar do
//      limiar, faxina na hora — pega crescimento rápido bem antes do teto.
//   3) Faxina de piso a cada 6h: garante limpeza mesmo com crescimento lento.
//   4) Alerta no WhatsApp se, mesmo após faxina, a pasta seguir crítica (sinal de
//      que algo não-limpável cresceu — merece olho humano).
const SESSAO_DIR    = path.join(DATA_DIR, 'sessao');
const LIMIAR_FAXINA = parseInt(process.env.LIMIAR_FAXINA, 10) || 20000; // dispara faxina preventiva
const LIMIAR_ALERTA = parseInt(process.env.LIMIAR_ALERTA, 10) || 45000; // avisa no WhatsApp (perigo)
let ultimoAlertaDisco = 0;
// Inicializado aqui para evitar TDZ: alertarDiscoCritico (abaixo) é chamada
// em faxinaSessao('boot') antes que a declaração original (mais abaixo) fosse alcançada.
let sockAtual = null;
let buscarGruposAgora = null; // exposta por iniciarBot para o endpoint /forcar-busca-grupos

function contarArquivosSessao() {
    try { return fs.readdirSync(SESSAO_DIR).length; } catch { return 0; }
}

function faxinaSessao(motivo) {
    const antes = contarArquivosSessao();
    const r = limparSessaoAntiga(500);
    const apagados = Object.values(r).reduce((s, x) => s + (x.apagados || 0), 0);
    const depois = contarArquivosSessao();
    if (apagados > 0) console.log(`🧹 sessao/ (${motivo}): ${apagados} arquivos removidos (${antes}→${depois})`, r);
    if (depois >= LIMIAR_ALERTA) alertarDiscoCritico(depois); // defesa em profundidade
    return { antes, depois, apagados };
}

async function alertarDiscoCritico(qtd) {
    if (!sockAtual || !sockAtual.user) return; // sem socket (ex.: boot) — só limpa, não avisa
    const agora = Date.now();
    if (agora - ultimoAlertaDisco < 6 * 60 * 60 * 1000) return; // no máx. 1 aviso a cada 6h
    try {
        await enviarAlerta(
            `🚨 *ALERTA — disco do bot enchendo*\n\n` +
            `A pasta da sessão está com *${qtd}* arquivos mesmo após a limpeza automática ` +
            `(teto ~65.000). Se bater no teto, o bot para de postar (grupo e Instagram).\n\n` +
            `Confira em /disco e /sessao-info. Limpeza manual, se precisar:\n` +
            `/sessao-info?limpar=sessao&confirmar=sim`);
        ultimoAlertaDisco = agora;
        registrarSucesso('Disco/Alerta', `Aviso de disco enviado (${qtd} arquivos)`);
    } catch (err) {
        registrarErro('Disco/Alerta', err.message);
    }
}

// Camada 1 — faxina no boot (antes de conectar; unlink libera inode mesmo com disco cheio).
faxinaSessao('boot');
// Camada 2 — verificação preventiva por limiar a cada 30 min.
setInterval(() => {
    const total = contarArquivosSessao();
    if (total > LIMIAR_FAXINA) faxinaSessao(`preventiva ${total}>${LIMIAR_FAXINA}`);
}, 30 * 60 * 1000);
// Camada 3 — faxina de piso a cada 6h.
setInterval(() => faxinaSessao('rotina 6h'), 6 * 60 * 60 * 1000);

// Armazena: stanzaId da mensagem WhatsApp → instagramPostId
const INSTAGRAM_POSTS_FILE = path.join(DATA_DIR, 'instagram_posts.json');

function carregarInstagramPosts() {
    try {
        if (fs.existsSync(INSTAGRAM_POSTS_FILE)) {
            const dados = JSON.parse(fs.readFileSync(INSTAGRAM_POSTS_FILE, 'utf8'));
            const mapa = new Map(Object.entries(dados));
            console.log(`📂 instagram_posts.json carregado: ${mapa.size} entradas`);
            return mapa;
        }
    } catch (err) {
        console.error('Erro ao carregar instagram_posts.json (corrompido?):', err.message);
        try { fs.renameSync(INSTAGRAM_POSTS_FILE, INSTAGRAM_POSTS_FILE + '.corrupt'); } catch {}
    }
    return new Map();
}

function salvarInstagramPosts() {
    try {
        const tmp = INSTAGRAM_POSTS_FILE + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(instagramPosts), null, 2));
        fs.renameSync(tmp, INSTAGRAM_POSTS_FILE);
    } catch (err) {
        console.error('Erro ao salvar instagram_posts.json:', err.message);
    }
}

const instagramPosts = carregarInstagramPosts(); // stanzaId → { postId, caption, hora }

// =============================================
//  MAPA DOS ANÚNCIOS REENCAMINHADOS AO GRUPO 8 (para marcar VENDIDO em cima)
// =============================================
// Armazena: stanzaId do anúncio original (grupo Ronei) → referência da mensagem
// que o bot postou no GRUPO 8. Permite responder ("marcar em cima") o anúncio
// do veículo sem reenviar a foto novamente.
const POSTS_GRUPO8_FILE = path.join(DATA_DIR, 'posts_grupo8.json');

function carregarPostsGrupo8() {
    try {
        if (fs.existsSync(POSTS_GRUPO8_FILE)) {
            const dados = JSON.parse(fs.readFileSync(POSTS_GRUPO8_FILE, 'utf8'));
            const mapa = new Map(Object.entries(dados));
            console.log(`📂 posts_grupo8.json carregado: ${mapa.size} entradas`);
            return mapa;
        }
    } catch (err) {
        console.error('Erro ao carregar posts_grupo8.json (corrompido?):', err.message);
        try { fs.renameSync(POSTS_GRUPO8_FILE, POSTS_GRUPO8_FILE + '.corrupt'); } catch {}
    }
    return new Map();
}

function salvarPostsGrupo8() {
    try {
        const tmp = POSTS_GRUPO8_FILE + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(postsGrupo8), null, 2));
        fs.renameSync(tmp, POSTS_GRUPO8_FILE);
    } catch (err) {
        console.error('Erro ao salvar posts_grupo8.json:', err.message);
    }
}

const postsGrupo8 = carregarPostsGrupo8(); // stanzaId original → { quoted, hora }

// Limpeza no boot — garante que arquivos não crescem sem fim mesmo sem o timer diário rodar
;(function limpezaBoot() {
    const limite = Date.now() - 7 * 24 * 60 * 60 * 1000;
    let rm8 = 0, rmIG = 0;
    for (const [id, d] of postsGrupo8.entries()) {
        if (!d || new Date(d.hora || 0).getTime() < limite) { postsGrupo8.delete(id); rm8++; }
    }
    for (const [id, d] of instagramPosts.entries()) {
        if (!d || new Date(d.hora || 0).getTime() < limite) { instagramPosts.delete(id); rmIG++; }
    }
    if (rm8 > 0 || rmIG > 0) {
        console.log(`🧹 Limpeza boot: ${rm8} postsGrupo8 + ${rmIG} instagramPosts antigos removidos`);
        if (rm8 > 0)  salvarPostsGrupo8();
        if (rmIG > 0) salvarInstagramPosts();
    }
})();

// =============================================
//  PERSISTÊNCIA DOS IDs DE GRUPOS
// =============================================
const GRUPOS_FILE = path.join(DATA_DIR, 'grupos.json');

function carregarGrupos() {
    try {
        if (fs.existsSync(GRUPOS_FILE)) {
            return JSON.parse(fs.readFileSync(GRUPOS_FILE, 'utf8'));
        }
    } catch {}
    return {};
}

function salvarGrupos(ids) {
    try {
        fs.writeFileSync(GRUPOS_FILE, JSON.stringify(ids, null, 2));
    } catch (err) {
        console.error('Erro ao salvar grupos.json:', err.message);
    }
}

let _cachedGrupos = carregarGrupos();
if (_cachedGrupos.origemId) {
    console.log(`📂 grupos.json carregado: IDs de grupos restaurados do disco (conecta sem aguardar busca)`);
}

// Guarda a referência (key + legenda) do anúncio postado no GRUPO 8.
// Só salva o texto (sem a imagem) para serializar com segurança e sobreviver a restart.
function registrarPostGrupo8(stanzaIdOriginal, enviada, legenda) {
    if (!stanzaIdOriginal || !enviada?.key) return;
    postsGrupo8.set(stanzaIdOriginal, {
        quoted: { key: enviada.key, message: { conversation: (legenda || '🚗').slice(0, 700) } },
        hora: new Date().toISOString(),
    });
    salvarPostsGrupo8();
}

// Limpa postsGrupo8 com mais de 7 dias (carro já vendido não precisa ficar em memória)
setInterval(() => {
    const limite = Date.now() - 7 * 24 * 60 * 60 * 1000;
    let removidos = 0;
    for (const [id, dado] of postsGrupo8.entries()) {
        if (!dado || new Date(dado.hora || 0).getTime() < limite) {
            postsGrupo8.delete(id);
            removidos++;
        }
    }
    if (removidos > 0) {
        console.log(`🧹 postsGrupo8: ${removidos} entradas antigas removidas`);
        salvarPostsGrupo8();
    }
}, 24 * 60 * 60 * 1000);

// Persiste e restaura filaRetry para dar visibilidade de retries perdidos em restart
const FILA_RETRY_FILE = path.join(DATA_DIR, 'fila_retry.json');

function salvarFilaRetry() {
    try {
        fs.writeFileSync(FILA_RETRY_FILE, JSON.stringify(stats.filaRetry, null, 2));
    } catch (err) {
        console.error('Erro ao salvar fila_retry.json:', err.message);
    }
}

(function alertarRetrysPerdidos() {
    if (!fs.existsSync(FILA_RETRY_FILE)) return;
    try {
        const pendentes = JSON.parse(fs.readFileSync(FILA_RETRY_FILE, 'utf8'));
        if (pendentes.length > 0) {
            console.warn(`⚠️  ${pendentes.length} retry(s) pendente(s) foram perdidos no restart anterior:`);
            pendentes.forEach(f => console.warn(`   → ${f.tipo} | stanzaId: ${f.stanzaId} | tentativa: ${f.tentativas}`));
        }
        fs.writeFileSync(FILA_RETRY_FILE, JSON.stringify([]));
    } catch {}
})();

// Restaura o último post postado para que /vendido-teste funcione após restart
function restaurarUltimoPost() {
    if (instagramPosts.size === 0) return null;
    let ultimoDado = null;
    let ultimaHora = 0;
    for (const dado of instagramPosts.values()) {
        const hora = new Date(dado.hora || 0).getTime();
        if (hora > ultimaHora && dado.postId) {
            ultimaHora = hora;
            ultimoDado = dado;
        }
    }
    if (ultimoDado) {
        console.log(`🔖 Último post restaurado do disco: ${ultimoDado.postId} — "${(ultimoDado.caption || '').slice(0, 50)}"`);
        return { postId: ultimoDado.postId, caption: ultimoDado.caption || '' };
    }
    return null;
}

// =============================================
//  MAKE WEBHOOK (Instagram)
// =============================================
const MAKE_WEBHOOK         = process.env.MAKE_WEBHOOK;
const MAKE_WEBHOOK_VENDIDO = process.env.MAKE_WEBHOOK_VENDIDO || MAKE_WEBHOOK;

if (!MAKE_WEBHOOK) {
    console.warn('⚠️  MAKE_WEBHOOK não definido — posts no Instagram NÃO funcionarão. Configure nas variáveis de ambiente.');
}

// Alerta de falha do Instagram:
// O Make.com chama /webhook-instagram-id com o postId quando publica com sucesso.
// Se esse retorno NAO chegar dentro do tempo abaixo, a postagem falhou (cenario
// desligado, token do Instagram expirado, etc.) e o bot avisa no WhatsApp.
const CONFIRMACAO_TIMEOUT_MS = 5 * 60 * 1000;   // espera 5 min pela confirmacao
const ALERTA_COOLDOWN_MS     = 30 * 60 * 1000;  // no maximo 1 alerta a cada 30 min
// So alerta sobre carros ainda "recentes". Se o bot ficou fora do ar por dias e
// volta com um monte de posts nao confirmados, nao adianta gritar sobre carro velho.
const JANELA_ALERTA_MAX_MS   = 6 * 60 * 60 * 1000; // 6h
// Numero (so digitos, com DDI) que recebe os alertas. Vazio = manda pro proprio
// numero do bot (aparece como "mensagem para voce mesmo" no WhatsApp).
const WHATSAPP_ALERTA        = (process.env.WHATSAPP_ALERTA || '').replace(/\D/g, '');
let   ultimoAlertaInstagram  = 0;

// Baixa mídia com timeout explícito (evita que download travado bloqueie o loop de mensagens)
function downloadComTimeout(msgOrObj, tipo, opts, baileysOpts, ms = 60000) {
    let timerId;
    const timeoutP = new Promise((_, reject) => {
        timerId = setTimeout(() => reject(new Error(`timeout: download de mídia demorou mais de ${ms / 1000}s`)), ms);
    });
    return Promise.race([
        downloadMediaMessage(msgOrObj, tipo, opts, baileysOpts).finally(() => clearTimeout(timerId)),
        timeoutP,
    ]);
}

// Redimensiona para 1080x1080 com fundo desfocado da própria imagem + watermark da marca
async function prepararImagemInstagram(buffer) {
    try {
        // Fundo: imagem esticada + desfoque + escurecimento leve
        const fundo = await sharp(buffer)
            .resize(1080, 1080, { fit: 'cover', position: 'center' })
            .blur(28)
            .modulate({ brightness: 0.55 })
            .jpeg({ quality: 80 })
            .toBuffer();

        // Imagem principal centralizada com transparência nas bordas
        const frente = await sharp(buffer)
            .resize(1080, 1080, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
            .png()
            .toBuffer();

        // Gradiente escuro + nome da marca na parte inferior
        const watermark = Buffer.from(`
            <svg width="1080" height="1080" xmlns="http://www.w3.org/2000/svg">
                <defs>
                    <linearGradient id="g" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="0%" stop-color="black" stop-opacity="0"/>
                        <stop offset="100%" stop-color="black" stop-opacity="0.72"/>
                    </linearGradient>
                </defs>
                <rect x="0" y="860" width="1080" height="220" fill="url(#g)"/>
                <text x="540" y="1040" font-family="Arial Black, Arial, sans-serif"
                      font-size="40" font-weight="900" fill="white"
                      text-anchor="middle" letter-spacing="3">MINAS BRASIL REPASSE</text>
            </svg>`);

        return await sharp(fundo)
            .composite([
                { input: frente, blend: 'over' },
                { input: watermark, blend: 'over' },
            ])
            .jpeg({ quality: 95 })
            .toBuffer();
    } catch (err) {
        registrarErro('Sharp', err.message);
        return buffer;
    }
}

// Formata a legenda do Instagram: cabeçalho + corpo + CTA + hashtags separadas
function formatarLegendaInstagram(texto) {
    const corpo = texto.trim().slice(0, 1900); // Instagram: máx 2200 chars; header+hashtags ocupam ~300
    return `🚗 MINAS BRASIL REPASSE

${corpo}

━━━━━━━━━━━━━━━━━━
💬 Consulte disponibilidade!
━━━━━━━━━━━━━━━━━━

.
.
.
#repasse #repasseminasbrasil #carrosbh #veiculosbh #seminovos #automoveis #carrosusados #minasbrasil #repassebh #comprarcarro #vendercarro #carrosminasgerais #bh`;
}

// Palavras que indicam REDUÇÃO DE PREÇO — NÃO postar no Instagram.
// ATENÇÃO: NÃO adicionar 'desconto' aqui. Vendedores usam "aceita desconto"
// como argumento de venda (negociação), não como aviso de preço reduzido.
// Adicionar 'desconto' bloqueia anúncios normais e impede postagem no Instagram.
// Só incluir palavras que indiquem que o preço EFETIVAMENTE BAIXOU em relação ao original.
const PALAVRAS_ABAIXOU = ['abaixou', 'abaixei', 'baixou', 'baixei', 'baixamos', 'reduzi', 'reduzido', 'nova oferta', 'novo valor', 'preço novo', 'valor novo'];

function isAnuncioAbaixouPreco(texto) {
    const lower = texto.toLowerCase();
    return PALAVRAS_ABAIXOU.some(p => lower.includes(p));
}

// Envia foto ou vídeo para Make (posta no Instagram) e guarda o postId retornado
// tipo: 'image' | 'video'
async function enviarMidiaParaMake(buffer, legenda, stanzaId, tipo = 'image', tentativa = 1) {
    if (!MAKE_WEBHOOK) {
        registrarErro('Make/Post', 'MAKE_WEBHOOK não configurado — configure a variável de ambiente no Render');
        stats.instagramFalha++;
        stats.diaFalha++;
        return;
    }
    try {
        const { url } = gerarUrlImagem(buffer, tipo === 'video' ? 'video/mp4' : 'image/jpeg');
        const payload = tipo === 'video'
            ? { action: 'post_video', caption: legenda, videoUrl: url, stanzaId }
            : { action: 'post',       caption: legenda, imageUrl: url, stanzaId };

        const res = await axios.post(MAKE_WEBHOOK, payload, { timeout: 60000 });

        stats.instagramPostado++;
        stats.diaPostado++;
        stats.ultimoInstagram = new Date().toLocaleString('pt-BR') + ' — ' + legenda.slice(0, 40);
        registrarSucesso('Instagram', `Postado! Status ${res.status}`);

        // Guarda stanzaId + legenda agora; o postId chega via /webhook-instagram-id depois.
        // Preserva postId existente caso o Make.com já tenha confirmado antes deste set.
        if (stanzaId) {
            const _existente = instagramPosts.get(stanzaId);
            instagramPosts.set(stanzaId, { postId: _existente?.postId || null, caption: legenda, hora: new Date().toISOString() });
            salvarInstagramPosts();
            registrarPostAds(stanzaId, legenda); // aprendizado: marca o carro como postado
            console.log(`🔖 Aguardando postId do Make.com para msg ${stanzaId}`);

            // Vigia a confirmacao: se o Make.com nao devolver o postId no prazo,
            // a publicacao falhou silenciosamente -> avisa no WhatsApp.
            // (A rede principal e o verificador periodico abaixo, que sobrevive a
            //  reinicio; este setTimeout so adianta o aviso no caminho feliz.)
            setTimeout(() => {
                const d = instagramPosts.get(stanzaId);
                if (d && !d.postId && !d.alertado) {
                    console.warn(`⚠️ Instagram NAO confirmou msg ${stanzaId} em ${CONFIRMACAO_TIMEOUT_MS / 60000}min — alertando`);
                    alertarFalhaInstagram(legenda)
                        .then(() => { d.alertado = true; salvarInstagramPosts(); })
                        .catch(() => {}); // verificarInstagramPendente fará nova tentativa
                }
            }, CONFIRMACAO_TIMEOUT_MS);
        }
        // Compatibilidade: se Make retornar o postId direto na resposta, usa também
        const postId = res.data?.postId || res.data?.id || null;
        if (postId && stanzaId) {
            const dado = instagramPosts.get(stanzaId) || { caption: legenda, hora: new Date().toISOString() };
            dado.postId = postId;
            instagramPosts.set(stanzaId, dado);
            salvarInstagramPosts();
            ultimoPostInstagram = { postId, caption: legenda };
            console.log(`🔖 Instagram postId armazenado direto: ${postId} (msg: ${stanzaId})`);
        }

        stats.filaRetry = stats.filaRetry.filter(f => f.stanzaId !== stanzaId);
        salvarFilaRetry();

    } catch (err) {
        registrarErro('Make/Post', `Tentativa ${tentativa}: ${err.message}`);

        if (tentativa < 3) {
            // 429 = rate limit do Instagram: espera mais longa (90s/180s) para respeitar o cooldown
            const status = err.response?.status;
            const espera = status === 429 ? tentativa * 90000 : tentativa * 30000;
            const motivo = status === 429 ? '⏳ Rate limit (429)' : '🔁 Erro transitório';
            console.log(`${motivo} — retentando em ${espera / 1000}s... (tentativa ${tentativa + 1}/3)`);
            const jaExiste = stats.filaRetry.find(f => f.stanzaId === stanzaId);
            if (!jaExiste) stats.filaRetry.push({ tipo: 'Post Instagram', stanzaId, tentativas: tentativa });
            else jaExiste.tentativas = tentativa;
            salvarFilaRetry();
            setTimeout(() => enviarMidiaParaMake(buffer, legenda, stanzaId, tipo, tentativa + 1), espera);
        } else {
            stats.instagramFalha++;
            stats.diaFalha++;
            registrarErro('Make/Post', `FALHOU 3x: ${legenda.slice(0, 40)}`);
            stats.filaRetry = stats.filaRetry.filter(f => f.stanzaId !== stanzaId);
            salvarFilaRetry();
            // Webhook falhou 3x sem registrar o stanzaId → alerta direto (sem depender do timer de confirmação)
            alertarFalhaInstagram(legenda);
        }
    }
}

// Marca post do Instagram como VENDIDO (adiciona comentário ou atualiza legenda)
async function marcarVendidoNoInstagram(stanzaIdCitado, tentativa = 1) {
    try {
        const dado = instagramPosts.get(stanzaIdCitado);

        if (!dado || !dado.postId) {
            console.log(
                '⚠️ VENDIDO: ' +
                (!dado ? 'mensagem não mapeada (post feito antes desta sessão).'
                       : 'postId ainda não chegou do Make.com — callback /webhook-instagram-id pendente.')
            );
            return;
        }

        await axios.post(MAKE_WEBHOOK_VENDIDO, {
            action: 'vendido',
            postId: dado.postId,
            caption: dado.caption,
        }, { timeout: 15000 });

        registrarSucesso('Instagram/Vendido', `Post ${dado.postId} marcado como VENDIDO!`);
        instagramPosts.delete(stanzaIdCitado);
        salvarInstagramPosts();

    } catch (err) {
        registrarErro('Make/Vendido', `Tentativa ${tentativa}: ${err.message}`);
        if (tentativa < 3) {
            setTimeout(() => marcarVendidoNoInstagram(stanzaIdCitado, tentativa + 1), 15000 * tentativa);
        } else {
            registrarErro('Make/Vendido', `FALHOU 3x — VENDIDO não marcado no Instagram: stanzaId ${stanzaIdCitado}`);
        }
    }
}

// Resolve o numero de alerta para o JID que o WhatsApp REALMENTE reconhece.
// Corrige a pegadinha do "nono digito" no Brasil: onWhatsApp devolve o JID
// canonico (com ou sem o 9), evitando a mensagem que "envia" mas nunca chega.
// Cacheia o resultado por numero pra nao consultar a cada envio.
let _destinoAlertaCache = null;
async function resolverDestinoAlerta() {
    if (!sockAtual || !sockAtual.user) return { erro: 'sem-socket' };
    const numeroBot = sockAtual.user.id.split(':')[0].split('@')[0];
    const numero = (WHATSAPP_ALERTA || numeroBot).replace(/\D/g, '');
    if (!numero) return { erro: 'sem-numero' };
    if (_destinoAlertaCache && _destinoAlertaCache.numero === numero && !_destinoAlertaCache.erroConsulta) return _destinoAlertaCache;
    const d = { numero, jid: `${numero}@s.whatsapp.net`, exists: null, usouProprioBot: !WHATSAPP_ALERTA };
    try {
        const r = await sockAtual.onWhatsApp(numero);
        if (r && r[0]) {
            d.exists = !!r[0].exists;
            if (r[0].exists && r[0].jid) d.jid = r[0].jid; // JID canonico (resolve o 9)
        }
    } catch (e) { d.erroConsulta = e.message; }
    _destinoAlertaCache = d;
    return d;
}
// Envia um texto pro WhatsApp de alerta, resolvendo o JID certo antes.
// Lanca erro com motivo claro se nao der (pra rota de teste reportar).
async function enviarAlerta(texto) {
    const d = await resolverDestinoAlerta();
    if (d.erro === 'sem-socket')  throw new Error('bot sem conexão com o WhatsApp');
    if (d.erro === 'sem-numero')  throw new Error('WHATSAPP_ALERTA vazio');
    if (d.exists === false)       throw new Error(`o número ${d.numero} não tem WhatsApp`);
    await sockAtual.sendMessage(d.jid, { text: texto });
    return d;
}

let ultimoAlertaGrupo = 0;

// Avisa o Douglas no WhatsApp quando um grupo essencial (origem/destino/aviso)
// nao e encontrado pelo nome — ex: grupo renomeado, ou bot removido dele.
// Sem isso a falha so aparecia no log do Render, que ninguem olha todo dia,
// e o bot parava de reencaminhar/postar em silencio.
async function alertarGrupoFaltando(faltando) {
    const agora = Date.now();
    if (agora - ultimoAlertaGrupo < ALERTA_COOLDOWN_MS) return; // ja alertou ha pouco

    try {
        if (!sockAtual || !sockAtual.user) {
            registrarErro('Grupos/Alerta', 'Sem socket ativo para enviar alerta');
            return;
        }
        const texto =
            `🚨 *ALERTA — grupo do WhatsApp não encontrado*\n\n` +
            `O bot não achou: ${faltando.join(', ')}.\n\n` +
            `Provável causa: o grupo foi renomeado, ou o número do bot saiu dele. ` +
            `Enquanto isso o bot não reencaminha/posta.\n\n` +
            `Confira o nome exato do grupo (variáveis GRUPO_ORIGEM_NOME / GRUPO_DESTINO_NOME / ` +
            `GRUPO_AVISO_NOME) e se o número do bot ainda está no grupo.`;
        await enviarAlerta(texto);
        ultimoAlertaGrupo = agora;
        registrarSucesso('Grupos/Alerta', 'Falta de grupo avisada no WhatsApp');
    } catch (err) {
        registrarErro('Grupos/Alerta', `Não conseguiu avisar: ${err.message}`);
    }
}

// Avisa o Douglas no WhatsApp quando o Instagram NAO confirma a publicacao.
// Com cooldown para nao floodar quando varios carros falham em sequencia.
async function alertarFalhaInstagram(legenda) {
    const agora = Date.now();
    if (agora - ultimoAlertaInstagram < ALERTA_COOLDOWN_MS) return; // ja alertou ha pouco

    try {
        if (!sockAtual || !sockAtual.user) {
            registrarErro('Instagram/Alerta', 'Sem socket ativo para enviar alerta');
            return;
        }
        const texto =
            `🚨 *ALERTA — Instagram não publicou*\n\n` +
            `Um carro foi enviado pro Make.com mas o Instagram NÃO confirmou a publicação em ` +
            `${CONFIRMACAO_TIMEOUT_MS / 60000} min.\n\n` +
            `Provável causa: cenário do Make.com desligado ou conexão do Instagram expirada ` +
            `(precisa reconectar o Instagram no Make.com).\n\n` +
            `🚗 Último carro afetado:\n${legenda.replace(/\n+/g, ' ').slice(0, 90)}…`;

        await enviarAlerta(texto);
        ultimoAlertaInstagram = agora; // só marca cooldown se o alerta foi enviado com sucesso
        registrarSucesso('Instagram/Alerta', 'Falha de confirmação avisada no WhatsApp');
    } catch (err) {
        registrarErro('Instagram/Alerta', `Não conseguiu avisar: ${err.message}`);
    }
}

// Rede de seguranca robusta a reinicio: o setTimeout de vigilancia vive so na
// memoria e se perde quando o bot reconecta (acontece varias vezes por dia). Este
// verificador rele o disco e alerta sobre qualquer carro que passou do prazo sem o
// postId do Make.com — assim uma quebra do Instagram nunca passa batida por dias.
function verificarInstagramPendente() {
    const agora = Date.now();
    let mudou = false;
    for (const [stanzaId, d] of instagramPosts) {
        if (!d || d.postId || d.alertado) continue;
        const idade = agora - new Date(d.hora || 0).getTime();
        if (idade <= CONFIRMACAO_TIMEOUT_MS) continue;   // ainda dentro do prazo, espera
        console.warn(`⚠️ Instagram não confirmou stanzaId=${stanzaId} após ${Math.floor(idade/60000)}min`);
        if (idade <= JANELA_ALERTA_MAX_MS) {
            const captura = d;
            alertarFalhaInstagram(captura.caption || '(sem legenda)')
                .then(() => { captura.alertado = true; salvarInstagramPosts(); })
                .catch(() => {}); // próxima rodada tentará novamente
        } else {
            d.alertado = true; // muito antigo para alertar, apenas sinaliza como processado
            mudou = true;
        }
    }
    if (mudou) salvarInstagramPosts();
}
setInterval(verificarInstagramPendente, CONFIRMACAO_TIMEOUT_MS);

// Monitor de silêncio: se o bot está conectado mas não recebe nenhuma mensagem
// do grupo do Ronei por HORAS_SEM_MSG_ALERTA horas durante o horário comercial
// (08h–22h BRT), pode estar com problema silencioso (grupo saiu, rede travada…).
let ultimoAlertaSilencio = 0;
function verificarSilencio() {
    if (stats.status !== 'conectado') return;         // só checa quando conectado
    if (!stats.ultimaMensagemEm && !stats.iniciadoEm) return;
    const agora = Date.now();
    // Hora BRT (UTC-3)
    const horaBRT = (new Date().getUTCHours() + 21) % 24;  // +21 = -3 mod 24
    if (horaBRT < 8 || horaBRT >= 22) return;              // fora do horário comercial
    const base = stats.ultimaMensagemEm
        ? new Date(stats.ultimaMensagemEm).getTime()
        : new Date(stats.iniciadoEm).getTime();
    const horas = (agora - base) / 3_600_000;
    if (horas < HORAS_SEM_MSG_ALERTA) return;
    if (agora - ultimoAlertaSilencio < 4 * 60 * 60 * 1000) return; // cooldown 4h
    ultimoAlertaSilencio = agora;
    const h = Math.floor(horas);
    const m = Math.round((horas - h) * 60);
    const duracao = h > 0 ? `${h}h${m > 0 ? m + 'min' : ''}` : `${m}min`;
    enviarAlerta(
        `⚠️ *Bot conectado mas sem receber mensagens há ${duracao}*\n\n` +
        `Horário comercial e nenhuma mensagem chegou do grupo do Ronei.\n` +
        `Verificar se o bot ainda está no grupo e se o WhatsApp está funcionando.`
    ).catch(e => registrarErro('AlertaSilencio', e.message));
}
setInterval(verificarSilencio, 30 * 60 * 1000); // checa a cada 30 min

// ============================================================================
//  IMPULSIONADOR DE ADS — 1x/semana manda no Zap os carros pra impulsionar.
//  (mesmo cerebro do projeto impulsionador-repasse, rodando aqui 24h). Nao gasta
//  nada: so sugere os carros + legendas dentro das regras do Meta pra o Douglas.
// ============================================================================
const ADS_DIA_SEMANA  = 1;   // 0=dom, 1=seg
const ADS_HORA        = 9;   // 9h (horario de BH)
const ADS_TOP_N       = 3;
const ADS_JANELA_DIAS = 10;
const ARQ_ULTIMO_ADS  = path.join(DATA_DIR, 'ultimo_pacote_ads.txt');

function adsParseCarro(caption = '') {
    const linhas = caption.split('\n').map(l => l.trim()).filter(Boolean);
    let modelo = '';
    const iCab = linhas.findIndex(l => /minas brasil repasse/i.test(l));
    for (let i = iCab + 1; i < linhas.length; i++) {
        if (!/^[\d.]+$/.test(linhas[i]) && !/mil km|^\d{4}$/i.test(linhas[i])) { modelo = linhas[i]; break; }
    }
    const ano    = (caption.match(/\b(20\d{2}|19\d{2})\b/) || [])[0] || '';
    const mVal   = caption.match(/valor:?\s*R?\$?\s*([\d.]+)/i);
    const precoN = mVal ? Number(mVal[1].replace(/\./g, '')) : 0;
    modelo = modelo.replace(/\s*\(.*?\)\s*/g, ' ').replace(/\s+/g, ' ').trim();
    return { modelo, ano, precoN, preco: precoN ? precoN.toLocaleString('pt-BR') : '' };
}
const adsFaixa = p => p < 60000 ? 'popular' : p < 120000 ? 'medio' : 'premium';
const adsModeloBase = m => (String(m).split(' ')[0] || '').toLowerCase();

// ── APRENDIZADO POR VENDA ────────────────────────────────────────────────
// O agente aprende com o que ACONTECE de verdade: registra cada carro postado
// e, quando e marcado VENDIDO, quanto tempo levou pra vender. Tipo que vende
// rapido = mais procura => sobe na fila do que vale impulsionar. So usa dado
// que o bot ja tem (sem API do Meta). Degrada gracioso: sem historico (< 3
// vendas), nao influencia nada e o pacote segue por recencia + variedade.
const HISTORICO_ADS_FILE = path.join(DATA_DIR, 'historico_ads.json');
function carregarHistoricoAds() {
    try { if (fs.existsSync(HISTORICO_ADS_FILE)) return JSON.parse(fs.readFileSync(HISTORICO_ADS_FILE, 'utf8')); }
    catch (e) { console.error('historico_ads load:', e.message); }
    return [];
}
let historicoAds = carregarHistoricoAds();
function salvarHistoricoAds() {
    try { fs.writeFileSync(HISTORICO_ADS_FILE, JSON.stringify(historicoAds.slice(-500), null, 2)); }
    catch (e) { console.error('historico_ads save:', e.message); }
}
function registrarPostAds(stanzaId, caption) {
    try {
        const c = adsParseCarro(caption || '');
        if (!c.modelo || !c.precoN) return;
        historicoAds.push({
            stanzaId, modelo: c.modelo, modeloBase: adsModeloBase(c.modelo),
            ano: c.ano, precoN: c.precoN, faixa: adsFaixa(c.precoN),
            postadoEm: new Date().toISOString(), vendidoEm: null, diasAteVenda: null,
        });
        salvarHistoricoAds();
    } catch (e) { console.error('registrarPostAds:', e.message); }
}
function registrarVendaAds(stanzaId) {
    try {
        const reg = [...historicoAds].reverse().find(r => r.stanzaId === stanzaId && !r.vendidoEm);
        if (!reg) return;
        reg.vendidoEm = new Date().toISOString();
        const dias = (Date.now() - new Date(reg.postadoEm).getTime()) / 864e5;
        reg.diasAteVenda = Math.max(0, Math.round(dias * 10) / 10);
        salvarHistoricoAds();
    } catch (e) { console.error('registrarVendaAds:', e.message); }
}
// Marca no historico que o carro (pelo postId do IG) foi IMPULSIONADO — pra medir se anuncio acelera venda.
function registrarImpulsionadoAds(postId) {
    try {
        if (!postId) return;
        let stanzaId = null;
        for (const [sid, d] of instagramPosts) { if (d && d.postId === postId) { stanzaId = sid; break; } }
        if (!stanzaId) return;
        const reg = [...historicoAds].reverse().find(r => r.stanzaId === stanzaId);
        if (reg && !reg.impulsionadoEm) { reg.impulsionadoEm = new Date().toISOString(); salvarHistoricoAds(); }
    } catch (e) { console.error('registrarImpulsionadoAds:', e.message); }
}
// Compara tempo medio de venda: carros IMPULSIONADOS vs NAO impulsionados (o ROI real do anuncio).
function adsRoiImpulsionamento() {
    const vendidos = historicoAds.filter(r => r.vendidoEm && typeof r.diasAteVenda === 'number');
    const media = arr => arr.length ? Math.round(arr.reduce((s, r) => s + r.diasAteVenda, 0) / arr.length * 10) / 10 : null;
    const imp = vendidos.filter(r => r.impulsionadoEm);
    const nao = vendidos.filter(r => !r.impulsionadoEm);
    return { impulsionados: { n: imp.length, mediaDias: media(imp) }, naoImpulsionados: { n: nao.length, mediaDias: media(nao) } };
}
// Agrega o historico em placar por faixa e por modelo (so vendas confirmadas).
function adsAprendizado() {
    const vendidos = historicoAds.filter(r => r.vendidoEm && typeof r.diasAteVenda === 'number');
    const agrupar = chave => {
        const g = {};
        for (const r of vendidos) {
            const k = r[chave]; if (!k) continue;
            g[k] = g[k] || { vendas: 0, somaDias: 0 };
            g[k].vendas++; g[k].somaDias += r.diasAteVenda;
        }
        for (const k in g) g[k].mediaDias = Math.round(g[k].somaDias / g[k].vendas * 10) / 10;
        return g;
    };
    return { amostra: vendidos.length, porFaixa: agrupar('faixa'), porModelo: agrupar('modeloBase') };
}
// Nota de um carro: quanto mais rapido o tipo dele vende, maior o score.
// Modelo pesa mais que faixa; volume de vendas da confianca (log).
function adsScore(carro, ap) {
    ap = ap || adsAprendizado();
    if (ap.amostra < 3) return 0;                        // poucos dados: nao mexe
    const gf = ap.porFaixa[adsFaixa(carro.precoN)];
    const gm = ap.porModelo[adsModeloBase(carro.modelo)];
    let s = 0;
    if (gf) s += Math.max(0, 15 - gf.mediaDias) * (1 + Math.log2(1 + gf.vendas));
    if (gm) s += Math.max(0, 15 - gm.mediaDias) * (1 + Math.log2(1 + gm.vendas)) * 1.5;
    return Math.round(s * 10) / 10;
}
// Frase curta explicando por que priorizou (vazia se ainda nao ha dados).
function adsPorque(carro, ap) {
    ap = ap || adsAprendizado();
    if (ap.amostra < 3) return '';
    const gm = ap.porModelo[adsModeloBase(carro.modelo)];
    const gf = ap.porFaixa[adsFaixa(carro.precoN)];
    if (gm && gm.vendas >= 2 && gm.mediaDias <= 7)
        return `🔥 ${carro.modelo.split(' ')[0]} vem vendendo rápido (${gm.vendas} em ~${gm.mediaDias}d)`;
    if (gf && gf.vendas >= 3 && gf.mediaDias <= 7)
        return `🔥 faixa ${adsFaixa(carro.precoN)} está saindo rápido (${gf.vendas} em ~${gf.mediaDias}d)`;
    return '';
}

const ADS_TEMPLATES = [
    c => `🚗 Repasse da semana em BH — ${c.modelo}${c.ano ? ' ' + c.ano : ''}${c.preco ? ', R$ ' + c.preco : ''}.\nCarro conferido, pagamento à vista via PIX/TED.\nToda semana entram novos: siga o @repasseminasbrasil e veja antes de todo mundo 👇`,
    c => `${c.modelo}${c.ano ? ' ' + c.ano : ''} com preço de repasse 🚗\nAbaixo da tabela, à vista, carro conferido.\nEsse e outros estão no nosso perfil — segue o @repasseminasbrasil.`,
    c => `Tá de olho em ${c.modelo} em Belo Horizonte? 👀\n${c.preco ? 'R$ ' + c.preco + ', à vista.\n' : 'À vista.\n'}Todo dia entram repasses novos: segue pra ver em primeira mão 🚗`,
];
function adsSelecionar(itens, n) {
    const out = [], fx = new Set(), md = new Set();
    const mb = it => (it.carro.modelo.split(' ')[0] || '').toLowerCase();
    for (const it of itens) { if (out.length >= n) break; const f = adsFaixa(it.carro.precoN), m = mb(it); if (!fx.has(f) && !md.has(m)) { out.push(it); fx.add(f); md.add(m); } }
    for (const it of itens) { if (out.length >= n) break; const m = mb(it); if (!out.includes(it) && !md.has(m)) { out.push(it); md.add(m); } }
    for (const it of itens) { if (out.length >= n) break; if (!out.includes(it)) out.push(it); }
    return out;
}
// Arquivo com os itens do ultimo pacote enviado (pra a aprovacao "SIM N" achar).
const ARQ_PACOTE_ITENS = path.join(DATA_DIR, 'ultimo_pacote_ads_itens.json');
function adsSalvarItens(pacote) {
    try {
        const itens = pacote.map((it, i) => ({
            n: i + 1, modelo: it.carro.modelo, ano: it.carro.ano, preco: it.carro.preco,
            postId: it.postId || null, caption: it.caption || '',
        }));
        fs.writeFileSync(ARQ_PACOTE_ITENS, JSON.stringify({ em: new Date().toISOString(), itens }, null, 2));
    } catch (e) { console.error('adsSalvarItens:', e.message); }
}
function adsLerItens() {
    try { if (fs.existsSync(ARQ_PACOTE_ITENS)) return JSON.parse(fs.readFileSync(ARQ_PACOTE_ITENS, 'utf8')).itens || []; }
    catch (e) { /* sem pacote ainda */ }
    return [];
}
// Monta o pacote (itens estruturados, ordenados por aprendizado + variedade).
function adsMontarPacote() {
    const corte = Date.now() - ADS_JANELA_DIAS * 864e5;
    const ap = adsAprendizado();
    const itens = [...instagramPosts.values()]
        .filter(d => d && d.caption)
        .map(d => ({ hora: d.hora, postId: d.postId, caption: d.caption, carro: adsParseCarro(d.caption) }))
        .filter(it => it.carro.modelo && it.carro.precoN > 0)
        .filter(it => it.postId)   // so da pra impulsionar post que EXISTE no IG (postId confirmado pelo Make)
        .filter(it => !it.hora || new Date(it.hora).getTime() >= corte)
        .sort((a, b) => {
            const sa = adsScore(a.carro, ap), sb = adsScore(b.carro, ap);
            if (sb !== sa) return sb - sa;                        // aprendizado manda
            return new Date(b.hora || 0) - new Date(a.hora || 0); // recencia desempata
        });
    return { pacote: adsSelecionar(itens, ADS_TOP_N), ap };
}
function adsMontarTexto() {
    const { pacote, ap } = adsMontarPacote();
    if (!pacote.length) return null;
    adsSalvarItens(pacote);                          // guarda pra aprovacao por "SIM N"
    const cfg = adsMeta.config();
    let txt = `🚀 *IMPULSIONAR ESTA SEMANA*\n${pacote.length} carros pra trazer gente nova pro perfil.\n`;
    if (ap.amostra >= 3) txt += `_Escolha baseada em ${ap.amostra} vendas: priorizei o que vende mais rápido._\n`;
    pacote.forEach((it, i) => {
        const c = it.carro;
        const porque = adsPorque(c, ap);
        txt += `\n*${i + 1}. ${c.modelo} ${c.ano}* — R$ ${c.preco} [${adsFaixa(c.precoN)}]\n`;
        if (porque) txt += `${porque}\n`;
        txt += `${ADS_TEMPLATES[i % ADS_TEMPLATES.length](c)}\n`;
    });
    txt += `\n———\n📲 *Pra impulsionar (leva gente pro seu perfil):*\n` +
           `1. Abra o post do carro no Instagram\n` +
           `2. Toque em *Impulsionar publicação*\n` +
           `3. Objetivo: *Mais visitas ao perfil*\n` +
           `4. Público: *Belo Horizonte* • ~R$ ${cfg.tetoDia}/dia por ${cfg.dias} dias\n` +
           `5. Confirmar\n` +
           `\nDica: 1 carro por vez pra medir qual traz mais seguidor. A legenda acima já está pronta pra colar.`;
    return txt;
}
// Processa "SIM N": sobe o anuncio do item N do ultimo pacote (com trava de teto).
async function adsAprovar(n, ativar) {
    const itens = adsLerItens();
    const item = itens.find(it => it.n === n);
    if (!item) return `Não achei o carro ${n} no último pacote. Abra /pacote-ads pra ver os números, ou /testar-pacote pra reenviar.`;
    const post = { instagramMediaId: item.postId, modelo: item.modelo, legenda: item.caption };
    try {
        const r = await adsMeta.subirAnuncio({ dataDir: DATA_DIR, post, ativar });
        if (!r.ok) return `❌ Não subi o *${item.modelo}*: ${r.motivo}.`;
        if (r.dryRun) {
            const p = r.plano.resumo;
            return `🧪 *Simulação — ${item.modelo}*\nSubiria um anúncio de R$ ${p.orcamentoDia}/dia por ${p.dias} dias (R$ ${p.gastoPrevisto}), público Belo Horizonte, objetivo visitas ao perfil.\nFalta só ligar o token do Meta pra valer — aí esse mesmo *SIM* sobe de verdade. Nada foi gasto.`;
        }
        registrarImpulsionadoAds(item.postId);   // marca pro aprendizado de ROI (anuncio acelera venda?)
        const estado = ativar
            ? `*ativo* — em análise do Meta; começa a rodar sozinho após aprovação`
            : `*pausado* — confira e ative no Gerenciador`;
        return `✅ *${item.modelo}* — anúncio criado ${estado} (R$ ${r.teto.orcamentoTotal} por ${adsMeta.config().dias} dias). Gasto comprometido no mês: R$ ${r.teto.totalMes} de R$ ${adsMeta.config().tetoMes}.`;
    } catch (e) {
        registrarErro('Ads/Aprovar', e.message);
        return `❌ Deu erro ao subir o *${item.modelo}*: ${e.message}`;
    }
}
// Monta a mensagem de resultado dos anuncios pro Zap.
function adsTextoResultado(campanhas) {
    let txt = `📊 *RESULTADO DOS ANÚNCIOS* (últimos 30 dias)\n`;
    for (const c of campanhas) {
        const modelo = (c.nome || 'Anúncio').replace(/^Repasse \| /, '').replace(/ \| \d{4}-\d{2}$/, '');
        txt += `\n*${modelo}*\n`;
        txt += `• Alcance: ${c.alcance.toLocaleString('pt-BR')} pessoas\n`;
        txt += `• Cliques/visitas ao perfil: ${c.cliques}\n`;
        if (c.custoPorClique != null) txt += `• Custo por clique: R$ ${c.custoPorClique.toFixed(2)}\n`;
        txt += `• Gasto até agora: R$ ${c.gasto.toFixed(2)}\n`;
    }
    return txt;
}
// Resumo da semana (postados, vendidos, tempo medio, o que vende mais rapido) — vai junto do pacote de segunda.
function adsTextoRelatorio() {
    const semana = Date.now() - 7 * 864e5;
    const postados = historicoAds.filter(r => r.postadoEm && new Date(r.postadoEm).getTime() >= semana);
    const vendidos = historicoAds.filter(r => r.vendidoEm && new Date(r.vendidoEm).getTime() >= semana);
    const media = vendidos.length ? Math.round(vendidos.reduce((s, r) => s + (r.diasAteVenda || 0), 0) / vendidos.length * 10) / 10 : null;
    const ap = adsAprendizado();
    const top = Object.entries(ap.porModelo).sort((a, b) => a[1].mediaDias - b[1].mediaDias)[0];
    let txt = `📈 *RESUMO DA SEMANA*\n`;
    txt += `• Carros postados: ${postados.length}\n`;
    txt += `• Vendidos: ${vendidos.length}` + (media != null ? ` (média ${media} dias pra vender)` : '') + `\n`;
    if (top) txt += `• Vende mais rápido: ${top[0]} (~${top[1].mediaDias} dias)\n`;
    return txt;
}
// Verifica se um JID e do Douglas (WHATSAPP_ALERTA), ignorando o nono digito.
function ehDoDouglas(jid) {
    if (!jid || jid.endsWith('@g.us')) return false;                 // grupo, nao
    const num = jid.split('@')[0].split(':')[0].replace(/\D/g, '');
    if (!num || !WHATSAPP_ALERTA) return false;
    const norm = s => s.replace(/^(\d{2})(\d{2})9?(\d{8})$/, '$1$2$3'); // tira o 9 do celular
    return norm(num) === norm(WHATSAPP_ALERTA);
}
async function adsEnviarPacote() {
    const texto = adsMontarTexto();
    if (!texto) return;
    try {
        await enviarAlerta(adsTextoRelatorio() + '\n———\n' + texto);   // resumo da semana + pacote
        registrarSucesso('Ads', 'Relatório + pacote semanal enviados no WhatsApp');
    } catch (err) { registrarErro('Ads', err.message); }
}
// Impulsiona SOZINHO o melhor carro da semana (o topo do pacote) — so quando ADS_AUTO=1 no Render.
// Desligado por padrao: e gastar dinheiro sozinho. Sempre respeita o teto e avisa no Zap.
async function adsImpulsionarAuto() {
    if (process.env.ADS_AUTO !== '1') return;   // trava: so roda se o Douglas ligar no Render
    try {
        const { pacote } = adsMontarPacote();
        const top = pacote[0];
        if (!top || !top.postId) return;         // sem carro impulsionavel: nao faz nada
        const post = { instagramMediaId: top.postId, modelo: top.carro.modelo, legenda: top.caption };
        const r = await adsMeta.subirAnuncio({ dataDir: DATA_DIR, post, ativar: true });
        if (!r.ok) { await enviarAlerta(`🤖 Auto-impulsionamento pulou o *${top.carro.modelo}*: ${r.motivo}.`); return; }
        registrarImpulsionadoAds(top.postId);
        await enviarAlerta(`🤖 *Impulsionei sozinho* o *${top.carro.modelo}* (o que mais tende a render essa semana). Ativo, R$ ${r.teto.orcamentoTotal} por ${adsMeta.config().dias} dias. Comprometido no mês: R$ ${r.teto.totalMes} de R$ ${adsMeta.config().tetoMes}.`);
        registrarSucesso('Ads', `Auto-impulsionamento: ${top.carro.modelo}`);
    } catch (e) { registrarErro('Ads/Auto', e.message); }
}
// Agenda 1x/semana (segunda 9h BH). Verifica a cada 30min + dedup por arquivo,
// pra sobreviver a reinicio sem duplicar nem perder. Fuso fixo em Sao Paulo.
setInterval(() => {
    const spStr = new Date().toLocaleString('en-US', { timeZone: 'America/Sao_Paulo', hour12: false });
    const sp = new Date(spStr);
    if (sp.getDay() !== ADS_DIA_SEMANA || sp.getHours() < ADS_HORA) return;
    const hoje = new Date().toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });
    try { if (fs.existsSync(ARQ_ULTIMO_ADS) && fs.readFileSync(ARQ_ULTIMO_ADS, 'utf8').trim() === hoje) return; } catch {}
    let adsDedup = false;
    try { fs.writeFileSync(ARQ_ULTIMO_ADS, hoje); adsDedup = true; } catch (e) { console.error('ads dedup write:', e.message); }
    if (!adsDedup) return; // se não conseguiu marcar como enviado, não envia (evita spam em disco cheio)
    adsEnviarPacote();
    adsImpulsionarAuto();   // se ADS_AUTO=1, impulsiona sozinho o melhor da semana (senao nao faz nada)
}, 30 * 60 * 1000);

// Monitor de resultado dos anuncios: 1x/dia avisa no Zap como estao rendendo (dedup por dia).
// So avisa quando ha campanha com entrega nos ultimos 7 dias — quando nao ha, fica quieto.
const ARQ_ULTIMO_RESULTADO = path.join(DATA_DIR, 'ultimo_resultado_ads.txt');
setInterval(async () => {
    const hoje = new Date().toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });
    try { if (fs.existsSync(ARQ_ULTIMO_RESULTADO) && fs.readFileSync(ARQ_ULTIMO_RESULTADO, 'utf8').trim() === hoje) return; } catch {}
    try {
        const r = await adsMeta.resultadoCampanhas();
        if (r.dryRun || !r.campanhas.length) return;   // sem token ou sem entrega ainda: nao avisa
        await enviarAlerta(adsTextoResultado(r.campanhas));
        try { fs.writeFileSync(ARQ_ULTIMO_RESULTADO, hoje); } catch {}
        registrarSucesso('Ads', 'Resultado dos anuncios avisado no WhatsApp');
    } catch (e) { registrarErro('Ads/Resultado', e.message); }
}, 6 * 60 * 60 * 1000);   // checa a cada 6h; avisa no maximo 1x/dia

// Último post do Instagram (para /vendido-teste) — restaurado do disco se disponível
let ultimoPostInstagram = restaurarUltimoPost();

// Deduplicação de mensagens: Baileys pode entregar o mesmo msg.key.id mais de uma vez
// durante reconexão rápida — sem isso, um único anúncio seria reencaminhado duas vezes
// e postado duas vezes no Instagram.
const msgIdsProcessados = new Set();

// Persistência dos IDs processados (sobrevive a restarts — cobre reconexões do Baileys
// que re-entregam mensagens recentes após queda). Salva a cada 1min; restaura IDs com
// menos de 1h no boot, pra cobrir o janela de re-entrega sem lotar o disco.
const MSGS_PROCESSADAS_FILE = path.join(DATA_DIR, 'msgs_processadas.json');
(function carregarMsgsProcessadas() {
    try {
        if (!fs.existsSync(MSGS_PROCESSADAS_FILE)) return;
        const { ts, ids } = JSON.parse(fs.readFileSync(MSGS_PROCESSADAS_FILE, 'utf8'));
        if (Date.now() - ts > 2 * 60 * 60 * 1000) return; // arquivo com mais de 2h: ignora
        let carregados = 0;
        for (const id of ids) { if (id) { msgIdsProcessados.add(id); carregados++; } }
        if (carregados > 0) console.log(`📂 ${carregados} IDs de msgs processadas restaurados do disco (< 2h)`);
    } catch (e) { console.error('Erro ao carregar msgs_processadas.json:', e.message); }
})();
setInterval(() => {
    try {
        fs.writeFileSync(MSGS_PROCESSADAS_FILE, JSON.stringify({ ts: Date.now(), ids: [...msgIdsProcessados] }));
    } catch (e) { console.error('Erro ao salvar msgs_processadas.json:', e.message); }
}, 60 * 1000);

// Painel HTML de monitoramento
function gerarHtmlStatus(qrDataUrl) {
    const uptime = Math.floor((Date.now() - new Date(stats.iniciadoEm)) / 1000);
    const horas  = Math.floor(uptime / 3600);
    const mins   = Math.floor((uptime % 3600) / 60);
    const segs   = uptime % 60;

    if (qrDataUrl) {
        return `<html><head><meta charset="utf-8"><meta http-equiv="refresh" content="10">
        <style>body{font-family:Arial,sans-serif;text-align:center;padding:40px;background:#1a1a2e;color:#eee}
        h2{color:#00d4ff}img{border:4px solid #00d4ff;border-radius:8px;padding:10px;background:#fff}</style></head>
        <body><h2>📱 Escaneie o QR Code com seu WhatsApp</h2>
        <img src="${qrDataUrl}"/><p>Página atualiza automaticamente a cada 10 segundos</p></body></html>`;
    }

    const corStatus = stats.status === 'conectado' ? '#00ff88' : stats.status === 'desconectado' ? '#ff4444' : '#ffaa00';
    const errosHtml = stats.erros.length === 0
        ? '<li style="color:#00ff88">Nenhum erro registrado ✅</li>'
        : stats.erros.map(e => `<li><b>${escapeHtml(e.hora)}</b> [${escapeHtml(e.contexto)}] ${escapeHtml(e.mensagem)}</li>`).join('');

    const filaHtml = stats.filaRetry.length === 0
        ? '<li style="color:#00ff88">Fila vazia ✅</li>'
        : stats.filaRetry.map(f => `<li>${escapeHtml(f.tipo)} — tentativa ${f.tentativas}</li>`).join('');

    return `<html><head><meta charset="utf-8"><meta http-equiv="refresh" content="15">
    <style>
      body{font-family:Arial,sans-serif;padding:20px;background:#1a1a2e;color:#eee;margin:0}
      h1{color:#00d4ff;font-size:22px} h2{color:#aaa;font-size:16px;border-bottom:1px solid #444;padding-bottom:5px}
      .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:12px;margin:20px 0}
      .card{background:#16213e;border-radius:10px;padding:16px;text-align:center;border:1px solid #0f3460}
      .num{font-size:32px;font-weight:bold;color:#00d4ff} .label{font-size:12px;color:#888;margin-top:4px}
      .status{display:inline-block;padding:4px 14px;border-radius:20px;font-weight:bold;font-size:14px}
      ul{background:#16213e;border-radius:8px;padding:12px 12px 12px 28px;max-height:160px;overflow-y:auto}
      li{font-size:13px;margin:3px 0;color:#ccc}
    </style></head>
    <body>
    <h1>🤖 Minas Brasil Repasse — Painel do Bot</h1>
    <p>Status: <span class="status" style="background:${corStatus};color:#000">${stats.status.toUpperCase()}</span>
    &nbsp;|&nbsp; ⏱ Uptime: ${horas}h ${mins}m ${segs}s
    &nbsp;|&nbsp; 🔄 Reconexões: ${stats.reconexoes}
    &nbsp;|&nbsp; <small>Atualiza em 15s</small></p>

    <p style="font-size:12px;margin:0 0 12px 0;color:#666">
      🔍 <a href="/health" style="color:#00d4ff">health</a>
      &nbsp;·&nbsp;<a href="/disco" style="color:#00d4ff">disco</a>
      &nbsp;·&nbsp;<a href="/sessao-info" style="color:#00d4ff">sessão</a>
      &nbsp;·&nbsp;<a href="/grupos" style="color:#00d4ff">grupos</a>
      &nbsp;·&nbsp;<a href="/forcar-busca-grupos" style="color:#00d4ff">re-buscar grupos</a>
      &nbsp;·&nbsp;<a href="/aprendizado" style="color:#00d4ff">aprendizado</a>
      &nbsp;&nbsp;⚙️ <a href="/forcar-reconexao" style="color:#ffaa00">forçar reconexão</a>
      &nbsp;·&nbsp;<a href="/qr" style="color:#ffaa00">ver QR</a>
      &nbsp;·&nbsp;<a href="/reset-sessao" style="color:#ff4444">reset sessão</a>
    </p>

    <div class="grid">
      <div class="card"><div class="num">${stats.mensagensRecebidas}</div><div class="label">📨 Recebidas (total)</div></div>
      <div class="card"><div class="num">${stats.mensagensReencaminhadas}</div><div class="label">📤 Reencaminhadas (total)</div></div>
      <div class="card"><div class="num">${stats.instagramPostado}</div><div class="label">📸 Instagram OK (total)</div></div>
      <div class="card"><div class="num">${stats.instagramFalha}</div><div class="label">❌ Instagram Falha (total)</div></div>
      <div class="card"><div class="num">${imagensCache.size}</div><div class="label">🖼️ Imagens em Cache</div></div>
      <div class="card"><div class="num">${instagramPosts.size}</div><div class="label">🔖 Posts IG Mapeados</div></div>
      ${(() => { const pend = [...instagramPosts.values()].filter(d => d && !d.postId).length; const cor = pend > 0 ? '#ffaa00' : '#00ff88'; return `<div class="card" style="border-color:${cor}"><div class="num" style="color:${cor}">${pend}</div><div class="label">⏳ IG Sem Confirmação${pend > 0 ? ' ⚠️' : ''}</div></div>`; })()}
      <div class="card"><div class="num">${postsGrupo8.size}</div><div class="label">📋 Posts Grupo8</div></div>
      ${(() => { const qtd = contarArquivosSessao(); const cor = qtd >= LIMIAR_ALERTA ? '#ff4444' : qtd >= LIMIAR_FAXINA ? '#ffaa00' : '#00ff88'; return `<div class="card" style="border-color:${cor}"><div class="num" style="color:${cor}">${qtd}</div><div class="label">💾 Arquivos Sessão${qtd >= LIMIAR_FAXINA ? ' ⚠️' : ''}</div></div>`; })()}
    </div>

    <h2>📅 Hoje</h2>
    <div class="grid">
      <div class="card"><div class="num">${stats.diaReencaminhadas}</div><div class="label">📤 Reencaminhadas hoje</div></div>
      <div class="card"><div class="num">${stats.diaPostado}</div><div class="label">📸 Instagram OK hoje</div></div>
      <div class="card"><div class="num">${stats.diaFalha}</div><div class="label">❌ Falhas Instagram hoje</div></div>
      <div class="card"><div class="num">${stats.diaAnunciosAbaixouPreco}</div><div class="label">💲 Filtrados hoje (baixou preço)</div></div>
    </div>

    <h2>📡 Grupos WhatsApp</h2>
    <ul>
      <li>📥 Origem (${escapeHtml(GRUPO_ORIGEM_NOME)}): ${stats.grupos.origemNome ? '<b style="color:#00ff88">' + escapeHtml(stats.grupos.origemNome) + ' ✅</b>' : _cachedGrupos.origemNome ? '<b style="color:#ffaa00">' + escapeHtml(_cachedGrupos.origemNome) + ' ⏳ (cache)</b>' : '<b style="color:#ff4444">NÃO ENCONTRADO ❌</b>'}</li>
      <li>📤 Destino (${escapeHtml(GRUPO_DESTINO_NOME)}): ${stats.grupos.destinoNome ? '<b style="color:#00ff88">' + escapeHtml(stats.grupos.destinoNome) + ' ✅</b>' : _cachedGrupos.destinoNome ? '<b style="color:#ffaa00">' + escapeHtml(_cachedGrupos.destinoNome) + ' ⏳ (cache)</b>' : '<b style="color:#ff4444">NÃO ENCONTRADO ❌</b>'}</li>
      <li>📢 Aviso (${escapeHtml(GRUPO_AVISO_NOME)}): ${stats.grupos.avisoNome ? '<b style="color:#00ff88">' + escapeHtml(stats.grupos.avisoNome) + ' ✅</b>' : _cachedGrupos.avisoNome ? '<b style="color:#ffaa00">' + escapeHtml(_cachedGrupos.avisoNome) + ' ⏳ (cache)</b>' : '<b style="color:#ff4444">NÃO ENCONTRADO ❌</b>'}</li>
    </ul>

    <h2>📋 Últimos Erros</h2>
    <ul>${errosHtml}</ul>

    <h2>🔁 Fila de Reenvio (retry)</h2>
    <ul>${filaHtml}</ul>

    <h2>📌 Últimas Atividades</h2>
    <ul>
      <li>💬 Última mensagem: ${escapeHtml(stats.ultimaMensagem || 'nenhuma ainda')}</li>
      <li>📸 Último Instagram: ${escapeHtml(stats.ultimoInstagram || 'nenhum ainda')}</li>
      <li>📢 Último aviso matinal: ${escapeHtml(stats.ultimoAvisoMatinal || 'nenhum nesta sessão')}</li>
      <li>🔔 Alarme aponta para: ${WHATSAPP_ALERTA
          ? '<b style="color:#00ff88">' + escapeHtml(WHATSAPP_ALERTA) + '</b>'
          : '<b style="color:#ffaa00">⚠️ próprio bot — configure WHATSAPP_ALERTA no Render</b>'} &nbsp;<a href="/testar-alerta" style="color:#00d4ff">testar</a></li>
      <li>🕐 Bot iniciado em: ${new Date(stats.iniciadoEm).toLocaleString('pt-BR')}</li>
      <li>🟢 Última conexão: ${stats.ultimaConexao ? new Date(stats.ultimaConexao).toLocaleString('pt-BR') : 'nunca nesta sessão'}</li>
      <li>🔴 Última desconexão: ${stats.ultimaDesconexao ? new Date(stats.ultimaDesconexao).toLocaleString('pt-BR') : 'nenhuma'}</li>
    </ul>

    <h2>🧪 Teste Manual</h2>
    ${ultimoPostInstagram
        ? `<p style="color:#aaa">Último post: <b style="color:#fff">${escapeHtml(ultimoPostInstagram.caption.slice(0, 60))}...</b></p>
           <a href="/vendido-teste" style="display:inline-block;background:#ff4444;color:#fff;padding:12px 28px;border-radius:8px;text-decoration:none;font-size:16px;font-weight:bold;margin-top:8px">✅ Marcar último post como VENDIDO</a>`
        : `<p style="color:#888">Nenhum post feito ainda nesta sessão.<br>Aguarde um anúncio chegar do grupo Ronei Repasse.</p>`
    }
    </body></html>`;
}

let ultimoQR = null;

// Servidor web — painel + QR Code + serviço de imagens
http.createServer(async (req, res) => {
    try {
    const reqPath = req.url ? req.url.split('?')[0] : '/';
    // Rota QR dedicada: /qr
    if (reqPath === '/qr') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        if (ultimoQR) {
            const qrDataUrl = await QRCode.toDataURL(ultimoQR);
            res.end(`<html><head><meta charset="utf-8"><meta http-equiv="refresh" content="10">
            <style>body{font-family:Arial,sans-serif;text-align:center;padding:40px;background:#1a1a2e;color:#eee}
            h2{color:#00d4ff}img{border:4px solid #00d4ff;border-radius:8px;padding:10px;background:#fff}</style></head>
            <body><h2>📱 Escaneie o QR Code com seu WhatsApp</h2>
            <img src="${qrDataUrl}"/><p>Página atualiza automaticamente a cada 10 segundos</p>
            <p><a href="/" style="color:#00d4ff">← Voltar ao painel</a></p></body></html>`);
        } else {
            res.end(`<html><head><meta charset="utf-8"><meta http-equiv="refresh" content="5">
            <style>body{font-family:Arial,sans-serif;text-align:center;padding:60px;background:#1a1a2e;color:#eee}
            h2{color:#ffaa00}</style></head>
            <body><h2>⏳ Aguardando QR Code...</h2>
            <p>Status atual: <b>${stats.status}</b></p>
            <p>Se o bot está conectado, não é necessário escanear.</p>
            <p>Se está desconectado, acesse <a href="/reset-sessao" style="color:#ff4444">/reset-sessao</a> para forçar novo QR.</p>
            <p><a href="/" style="color:#00d4ff">← Voltar ao painel</a></p>
            <p style="color:#666;font-size:12px">Atualizando em 5s...</p></body></html>`);
        }
        return;
    }

    // Rota reset de sessão: /reset-sessao
    if (reqPath === '/reset-sessao') {
        try {
            const sessaoDir = path.join(DATA_DIR, 'sessao');
            if (fs.existsSync(sessaoDir)) {
                fs.readdirSync(sessaoDir).forEach(f => fs.unlinkSync(path.join(sessaoDir, f)));
            }
            if (sockAtual) { try { sockAtual.end(new Error('reset')); } catch {} sockAtual = null; }
            ultimoQR = null;
            botRodando = false;
            stats.status = 'reiniciando';
            registrarSucesso('Reset', 'Sessão apagada — gerando novo QR...');
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(`<html><head><meta charset="utf-8"><meta http-equiv="refresh" content="5;url=/qr">
            <style>body{font-family:Arial,sans-serif;text-align:center;padding:60px;background:#1a1a2e;color:#eee}
            h2{color:#00ff88}</style></head>
            <body><h2>✅ Sessão apagada!</h2>
            <p>O bot vai gerar um novo QR Code em instantes...</p>
            <p>Redirecionando para <a href="/qr" style="color:#00d4ff">/qr</a> em 5 segundos...</p></body></html>`);
            setTimeout(() => iniciarBot(), 1000);
        } catch (err) {
            res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(`<html><body style="background:#1a1a2e;color:#ff4444;font-family:Arial;text-align:center;padding:60px">
            <h2>❌ Erro ao apagar sessão: ${escapeHtml(err.message)}</h2>
            <a href="/" style="color:#00d4ff">Voltar</a></body></html>`);
        }
        return;
    }

    // Rota de teste VENDIDO: /vendido-teste
    if (reqPath === '/vendido-teste') {
        if (ultimoPostInstagram) {
            if (!ultimoPostInstagram.postId) {
                res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
                res.end(`<html><head><meta charset="utf-8"><meta http-equiv="refresh" content="5;url=/"></head>
                <body style="background:#1a1a2e;color:#ffaa00;font-family:Arial;text-align:center;padding:60px">
                <h2>⏳ PostId ainda não chegou do Make.com</h2>
                <p>O último carro foi enviado ao Make.com, mas o Instagram ainda não confirmou o postId.</p>
                <p>Aguarde alguns minutos e tente novamente, ou verifique se o cenário do Make.com está ativo.</p>
                <a href="/" style="color:#00d4ff">Voltar ao painel</a></body></html>`);
                return;
            }
            try {
                await axios.post(MAKE_WEBHOOK_VENDIDO, {
                    action: 'vendido',
                    postId: ultimoPostInstagram.postId,
                    caption: ultimoPostInstagram.caption,
                }, { timeout: 15000 });
                res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
                res.end(`<html><head><meta charset="utf-8"><meta http-equiv="refresh" content="3;url=/"></head>
                <body style="background:#1a1a2e;color:#eee;font-family:Arial;text-align:center;padding:60px">
                <h2 style="color:#00ff88">✅ Comando VENDIDO enviado com sucesso!</h2>
                <p>Post ID: <b>${escapeHtml(String(ultimoPostInstagram.postId))}</b></p>
                <p>Redirecionando para o painel...</p></body></html>`);
                registrarSucesso('Teste/Vendido', `Post ${ultimoPostInstagram.postId} marcado via painel`);
            } catch (err) {
                res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
                res.end(`<html><body style="background:#1a1a2e;color:#ff4444;font-family:Arial;text-align:center;padding:60px">
                <h2>❌ Erro: ${escapeHtml(err.message)}</h2><a href="/" style="color:#00d4ff">Voltar</a></body></html>`);
            }
        } else {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(`<html><head><meta http-equiv="refresh" content="3;url=/"></head>
            <body style="background:#1a1a2e;color:#ffaa00;font-family:Arial;text-align:center;padding:60px">
            <h2>⚠️ Nenhum post feito nesta sessão ainda.</h2>
            <p>Aguarde um anúncio chegar do grupo Ronei Repasse.</p>
            <a href="/" style="color:#00d4ff">Voltar</a></body></html>`);
        }
        return;
    }

    // Rota de callback do Make.com com o postId do Instagram
    // Make.com envia: POST /webhook-instagram-id  { stanzaId, postId }
    if (req.method === 'POST' && reqPath === '/webhook-instagram-id') {
        let body = '';
        const BODY_LIMIT = 65536; // 64 KB — stanzaId+postId é bem menor; rejeita payloads absurdos
        const bodyTimer = setTimeout(() => {
            if (!res.headersSent) {
                registrarErro('Webhook/Body', 'Timeout de 30s aguardando body — conexão descartada');
                res.writeHead(408, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ erro: 'timeout aguardando body' }));
            }
            req.destroy();
        }, 30000);
        req.on('error', (err) => {
            clearTimeout(bodyTimer);
            registrarErro('Webhook/Body', err.message);
            if (!res.headersSent) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ erro: 'erro no recebimento da requisição: ' + err.message }));
            }
        });
        req.on('data', chunk => {
            body += chunk;
            if (body.length > BODY_LIMIT) {
                clearTimeout(bodyTimer);
                registrarErro('Webhook/Body', `Payload muito grande (${body.length} bytes) — descartado`);
                if (!res.headersSent) {
                    res.writeHead(413, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ erro: 'payload muito grande' }));
                }
                req.destroy();
            }
        });
        req.on('end', () => {
            clearTimeout(bodyTimer);
            if (res.headersSent) return; // resposta já enviada (ex.: payload ultrapassou limite)
            try {
                const { stanzaId, postId } = JSON.parse(body);
                if (stanzaId && postId) {
                    const dado = instagramPosts.get(stanzaId) || { caption: '', hora: new Date().toISOString() };
                    dado.postId = postId;
                    if (!dado.hora) dado.hora = new Date().toISOString();
                    instagramPosts.set(stanzaId, dado);
                    ultimoPostInstagram = { postId, caption: dado.caption || '' };
                    salvarInstagramPosts();
                    registrarSucesso('Instagram/Callback', `postId ${postId} vinculado à msg ${stanzaId}`);
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ ok: true }));
                } else {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ erro: 'stanzaId e postId são obrigatórios' }));
                }
            } catch (err) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ erro: err.message }));
            }
        });
        return;
    }

    // Rota de teste do alarme: /testar-alerta — dispara um aviso na hora e mostra
    // pra qual numero ele foi, pra confirmar que o alarme aponta pro WhatsApp certo.
    if (reqPath === '/testar-alerta') {
        (async () => {
            try {
                if (!sockAtual || !sockAtual.user) {
                    res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
                    res.end(JSON.stringify({ ok: false, erro: 'Bot sem conexão com o WhatsApp agora — tente de novo em instantes' }));
                    return;
                }
                const d = await enviarAlerta('🧪 *Teste de alarme do bot Repasse*\n\nSe você recebeu esta mensagem, o alarme do Instagram está apontado para este WhatsApp. Pode ignorar. ✅');
                res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify({
                    ok: true,
                    numeroConfigurado: d.numero,
                    jidUsado: d.jid,
                    jidDiferenteDoNumeroCru: (d.numero + '@s.whatsapp.net' !== d.jid),
                    numeroTemWhatsapp: d.exists,
                    whatsappAlertaConfigurado: !!WHATSAPP_ALERTA,
                    aviso: WHATSAPP_ALERTA
                        ? 'Alarme configurado. Confira se a mensagem chegou nesse número.'
                        : 'ATENÇÃO: WHATSAPP_ALERTA está vazio → o alarme vai pro PRÓPRIO número do bot (você não vê). Configure WHATSAPP_ALERTA no Render com o seu número (DDI+DDD+número, só dígitos, ex: 5531999998888).',
                }, null, 2));
            } catch (err) {
                res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify({ ok: false, erro: err.message }));
            }
        })();
        return;
    }

    // Rota de teste do acrescimo: /testar-acrescimo — manda no WhatsApp o valor
    // que o bot esta somando aos precos agora, pra confirmar sem precisar
    // esperar um carro real passar pelo grupo.
    if (reqPath === '/testar-acrescimo') {
        (async () => {
            try {
                if (!sockAtual || !sockAtual.user) {
                    res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
                    res.end(JSON.stringify({ ok: false, erro: 'Bot sem conexão com o WhatsApp agora — tente de novo em instantes' }));
                    return;
                }
                const exemplo = 'R$ 50.000';
                const ajustado = ajustarPrecos(exemplo);
                await enviarAlerta(
                    `🧪 *Teste de acréscimo*\n\n` +
                    `Valor aplicado agora: *+R$ ${ACRESCIMO.toLocaleString('pt-BR')}*\n\n` +
                    `Exemplo: ${exemplo} → ${ajustado}`
                );
                res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify({ ok: true, acrescimo: ACRESCIMO, exemplo, ajustado }, null, 2));
            } catch (err) {
                res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify({ ok: false, erro: err.message }));
            }
        })();
        return;
    }

    // Rota de imagens: /img/:token ou /img/:token.jpg
    if (reqPath.startsWith('/img/')) {
        const token = reqPath.slice(5).replace(/\.jpg$/i, '');
        const dado = imagensCache.get(token);
        if (dado) {
            res.writeHead(200, { 'Content-Type': dado.contentType || 'image/jpeg', 'Cache-Control': 'no-cache' });
            res.end(dado.buffer);
        } else {
            res.writeHead(404);
            res.end('Imagem não encontrada ou expirada');
        }
        return;
    }

    // Carros recentes (fonte do agente Impulsionador) — só leitura, sem nada sensível.
    // Retorna as legendas dos carros ja postados, mais recentes primeiro.
    if (reqPath === '/carros') {
        const carros = [...instagramPosts.values()]
            .filter(d => d && d.caption)
            .sort((a, b) => new Date(b.hora || 0) - new Date(a.hora || 0))
            .map(d => ({ caption: d.caption, hora: d.hora || null, postId: d.postId || null }));
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ total: carros.length, carros }, null, 2));
        return;
    }

    // Pacote de ads da semana (ver/testar na hora): /pacote-ads
    if (reqPath === '/pacote-ads') {
        const texto = adsMontarTexto();
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(texto || 'Nenhum carro com preço válido na janela ainda.');
        return;
    }

    // Placar do aprendizado (o que o agente aprendeu com as vendas): /aprendizado
    if (reqPath === '/aprendizado') {
        const ap = adsAprendizado();
        const totalRegistrados = historicoAds.length;
        const aguardando = historicoAds.filter(r => !r.vendidoEm).length;
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        if (ap.amostra === 0) {
            res.end(
                `Ainda não há vendas registradas pra aprender.\n` +
                `Carros postados sendo acompanhados: ${totalRegistrados}.\n` +
                `Assim que os primeiros forem marcados VENDIDO, o placar aparece aqui.`);
            return;
        }
        const linha = (nome, g) => `  ${nome}: ${g.vendas} venda(s), média ${g.mediaDias} dia(s)`;
        const ordena = obj => Object.entries(obj).sort((a, b) => a[1].mediaDias - b[1].mediaDias);
        let txt = `📊 APRENDIZADO — o que o agente aprendeu com ${ap.amostra} venda(s)\n`;
        txt += `(quanto MENOS dias pra vender, mais procurado → mais prioridade no impulsionamento)\n\n`;
        txt += `Por faixa de preço (mais rápido primeiro):\n`;
        txt += (ordena(ap.porFaixa).map(([k, g]) => linha(k, g)).join('\n') || '  —');
        txt += `\n\nPor modelo (mais rápido primeiro):\n`;
        txt += (ordena(ap.porModelo).map(([k, g]) => linha(k, g)).join('\n') || '  —');
        txt += `\n\nCarros postados aguardando venda: ${aguardando}`;
        const roi = adsRoiImpulsionamento();
        if (roi.impulsionados.n > 0 || roi.naoImpulsionados.n > 0) {
            txt += `\n\n💰 Anúncio acelera a venda?\n`;
            txt += `  Impulsionados: ${roi.impulsionados.n} venda(s)` + (roi.impulsionados.mediaDias != null ? `, média ${roi.impulsionados.mediaDias} dia(s)` : '') + `\n`;
            txt += `  Sem impulsionar: ${roi.naoImpulsionados.n} venda(s)` + (roi.naoImpulsionados.mediaDias != null ? `, média ${roi.naoImpulsionados.mediaDias} dia(s)` : '') + `\n`;
            if (roi.impulsionados.mediaDias != null && roi.naoImpulsionados.mediaDias != null) {
                const dif = Math.round((roi.naoImpulsionados.mediaDias - roi.impulsionados.mediaDias) * 10) / 10;
                txt += dif > 0 ? `  → impulsionados vendem ~${dif} dia(s) mais rápido.` : `  → sem diferença clara ainda (precisa de mais vendas).`;
            }
        }
        res.end(txt);
        return;
    }

    // Dispara o pacote de ads AGORA no WhatsApp (sem esperar segunda): /testar-pacote
    if (reqPath === '/testar-pacote') {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        const texto = adsMontarTexto();
        if (!texto) {
            res.end('Nenhum carro com preço válido na janela ainda — nada pra enviar.');
            return;
        }
        try {
            const d = await enviarAlerta(texto);
            registrarSucesso('Ads', 'Pacote de teste enviado no WhatsApp (/testar-pacote)');
            res.end(
                `Pacote enviado.\n` +
                `Número configurado: ${d.numero}\n` +
                `JID que o WhatsApp reconhece: ${d.jid}\n` +
                (d.numero + '@s.whatsapp.net' !== d.jid
                    ? `⚠️ O JID é DIFERENTE do número cru — era esse o motivo de não chegar antes. Agora vai pro JID certo.\n`
                    : `JID igual ao número (sem pegadinha do 9).\n`) +
                (d.exists === false ? `⚠️ ATENÇÃO: esse número não consta no WhatsApp — confira o WHATSAPP_ALERTA no Render.\n` : ``) +
                `Confere o seu Zap agora.`);
        } catch (err) {
            res.end('Falhou ao enviar: ' + err.message);
        }
        return;
    }

    // Pausa TODAS as campanhas ativas (para o gasto na hora): /pausar-ads
    if (reqPath === '/pausar-ads') {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        try { res.end(await adsMeta.pausarTudo()); }
        catch (err) { res.end('Erro ao pausar: ' + err.message); }
        return;
    }

    // Status de cada anuncio (em analise / veiculando / rejeitado + motivo): /status-ads
    if (reqPath === '/status-ads') {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        try {
            const r = await adsMeta.statusAnuncios();
            if (r.dryRun) { res.end('Modo simulação (sem token).'); return; }
            if (!r.anuncios.length) { res.end('Nenhum anúncio na conta.'); return; }
            let txt = 'STATUS DOS ANÚNCIOS:\n';
            for (const a of r.anuncios) {
                txt += `\n• ${a.nome}: ${a.status}`;
                if (a.motivo) txt += `\n  motivo: ${a.motivo}`;
            }
            res.end(txt);
        } catch (err) { res.end('Erro: ' + err.message); }
        return;
    }

    // Resumo da semana (postados, vendidos, tempo medio): /relatorio  (?avisar=1 tambem manda no Zap)
    if (reqPath.startsWith('/relatorio')) {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        const txt = adsTextoRelatorio();
        if (new URL(req.url, 'http://x').searchParams.get('avisar') === '1') {
            try { await enviarAlerta(txt); } catch (e) { registrarErro('Ads/Relatorio', e.message); }
        }
        res.end(txt);
        return;
    }

    // Resultado dos anuncios (alcance, cliques/visitas, gasto): /resultado-ads  (?avisar=1 tambem manda no Zap)
    if (reqPath.startsWith('/resultado-ads')) {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        try {
            const r = await adsMeta.resultadoCampanhas();
            if (r.dryRun) { res.end('Modo simulação (sem token) — sem resultado real.'); return; }
            if (!r.campanhas.length) { res.end('Nenhum anúncio com entrega ainda. O Meta analisa e começa a rodar em algumas horas — o resultado aparece depois que a campanha rodar.'); return; }
            const params = new URL(req.url, 'http://x').searchParams;
            let txt = adsTextoResultado(r.campanhas);
            if (params.get('raw') === '1') {
                txt += `\n\n--- ações cruas (diagnóstico) ---`;
                for (const c of r.campanhas) txt += `\n${c.nome}: ${c.acoes.join(', ') || '(nenhuma ação registrada)'}`;
            }
            if (params.get('avisar') === '1') {
                try { await enviarAlerta(txt); } catch (e) { registrarErro('Ads/Resultado', e.message); }
            }
            res.end(txt);
        } catch (err) { res.end('Erro ao puxar resultado: ' + err.message); }
        return;
    }

    // Zera o comprometimento de gasto do mes (testes que criaram campanhas depois excluidas): /reset-gasto
    if (reqPath === '/reset-gasto') {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        adsMeta.resetarGasto(DATA_DIR);
        res.end('Comprometimento de gasto zerado. Agora o teto do mes conta do zero.');
        return;
    }

    // Dispara um carro do ultimo pacote AGORA, direto (sem depender do "SIM" no Zap): /disparo-teste?n=1
    // ?ativo=1 sobe o anuncio JA ATIVO (rodando); sem isso, sobe PAUSADO. Trava de teto sempre na frente.
    if (reqPath.startsWith('/disparo-teste')) {
        const params = new URL(req.url, 'http://x').searchParams;
        const n = Number(params.get('n') || 1);
        const ativar = params.get('ativo') === '1';
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        try {
            const item = adsLerItens().find(it => it.n === n);
            const resposta = await adsAprovar(n, ativar);
            res.end(`carro ${n}: ${item?.modelo}\npostId guardado: ${item?.postId}\n---\n${resposta}`);
        } catch (err) {
            res.end('Falhou no disparo: ' + err.message);
        }
        return;
    }

    // Politica de privacidade do app (URL exigida pra publicar o app no Meta): /privacidade
    if (reqPath === '/privacidade' || reqPath === '/privacy') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Política de Privacidade — Minas Brasil Repasse</title>
<style>body{font-family:system-ui,Arial,sans-serif;max-width:760px;margin:40px auto;padding:0 20px;line-height:1.6;color:#222}h1{font-size:1.5rem}h2{font-size:1.1rem;margin-top:1.6em}small{color:#666}</style>
</head><body>
<h1>Política de Privacidade</h1>
<small>Minas Brasil Repasse de Veículos — atualizado em 07/08/2026</small>
<h2>1. Sobre o aplicativo</h2>
<p>Este aplicativo é de uso interno da Minas Brasil Repasse de Veículos para publicar anúncios de veículos e gerenciar conteúdo e anúncios no perfil <strong>@repasseminasbrasil</strong> do Instagram, por meio das APIs oficiais da Meta.</p>
<h2>2. Dados coletados</h2>
<p>O aplicativo <strong>não coleta, não armazena e não compartilha dados pessoais de usuários finais</strong>. Ele apenas publica conteúdo (fotos e descrições de veículos) e cria/gerencia campanhas de anúncios na conta comercial da própria empresa.</p>
<h2>3. Uso das informações</h2>
<p>As informações processadas (fotos e textos dos veículos) são usadas exclusivamente para divulgar os veículos disponíveis para repasse.</p>
<h2>4. Compartilhamento</h2>
<p>Nenhum dado é vendido ou compartilhado com terceiros.</p>
<h2>5. Contato</h2>
<p>Dúvidas sobre esta política: <a href="mailto:douglassouza.com@gmail.com">douglassouza.com@gmail.com</a>.</p>
</body></html>`);
        return;
    }

    // Health check: /health — retorna JSON para monitoramento externo e keep-alive
    if (reqPath === '/health') {
        // Grace period: 503 somente após 3 min desconectado; evita restart do Render durante reconexão transitória
        const desconectadoMs = stats.ultimaDesconexao && stats.status !== 'conectado'
            ? Date.now() - new Date(stats.ultimaDesconexao).getTime() : 0;
        const httpStatus = stats.status === 'conectado' || stats.status === 'aguardando_qr' || desconectadoMs < 3 * 60 * 1000 ? 200 : 503;
        res.writeHead(httpStatus, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            status: stats.status,
            uptime: Math.floor((Date.now() - new Date(stats.iniciadoEm)) / 1000),
            reconexoes: stats.reconexoes,
            mensagensRecebidas: stats.mensagensRecebidas,
            mensagensReencaminhadas: stats.mensagensReencaminhadas,
            instagramPostado: stats.instagramPostado,
            instagramFalha: stats.instagramFalha,
            instagramPendentes: [...instagramPosts.values()].filter(d => d && !d.postId).length,
            postsGrupo8Count: postsGrupo8.size,
            historicoAdsCount: historicoAds.length,
            anunciosAbaixouPreco: stats.anunciosAbaixouPreco,
            diaReencaminhadas: stats.diaReencaminhadas,
            diaPostado: stats.diaPostado,
            diaFalha: stats.diaFalha,
            diaAnunciosAbaixouPreco: stats.diaAnunciosAbaixouPreco,
            filaRetry: stats.filaRetry.length,
            startedAt: stats.iniciadoEm,
            ultimaConexao: stats.ultimaConexao,
            ultimaDesconexao: stats.ultimaDesconexao,
            arquivosSessao: contarArquivosSessao(),
            grupos: {
                origemEncontrado: !!stats.grupos.origemNome,
                destinoEncontrado: !!stats.grupos.destinoNome,
                avisoEncontrado: !!stats.grupos.avisoNome,
                origemNome: stats.grupos.origemNome || null,
                destinoNome: stats.grupos.destinoNome || null,
                avisoNome: stats.grupos.avisoNome || null,
                origemFromCache: !stats.grupos.origemNome && !!_cachedGrupos.origemId,
                destinoFromCache: !stats.grupos.destinoNome && !!_cachedGrupos.destinoId,
                avisoFromCache: !stats.grupos.avisoNome && !!_cachedGrupos.avisoId,
            },
        }));
        return;
    }

    // Diagnóstico de disco: /disco — mostra o que ocupa espaço em DATA_DIR (só leitura)
    if (reqPath === '/disco') {
        const itens = [];
        try {
            for (const nome of fs.readdirSync(DATA_DIR)) {
                const p = path.join(DATA_DIR, nome);
                let st;
                try { st = fs.statSync(p); } catch { continue; }
                if (st.isDirectory()) {
                    const t = tamanhoPasta(p);
                    itens.push({ nome: nome + '/', tamanho: fmtBytes(t.bytes), bytes: t.bytes, arquivos: t.arquivos });
                } else {
                    itens.push({ nome, tamanho: fmtBytes(st.size), bytes: st.size, arquivos: 1 });
                }
            }
        } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ erro: err.message, dataDir: DATA_DIR }));
            return;
        }
        itens.sort((a, b) => b.bytes - a.bytes);
        const totalBytes = itens.reduce((s, i) => s + i.bytes, 0);

        let disco;
        try {
            const s = fs.statfsSync(DATA_DIR);
            const total = s.blocks * s.bsize;
            const livre = s.bavail * s.bsize;
            disco = {
                total: fmtBytes(total),
                usado: fmtBytes(total - livre),
                livre: fmtBytes(livre),
                percentualUsado: ((1 - livre / total) * 100).toFixed(1) + '%',
            };
        } catch (e) {
            disco = { erro: e.message };
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ dataDir: DATA_DIR, disco, totalDataDir: fmtBytes(totalBytes), itens }, null, 2));
        return;
    }

    // Sessão do WhatsApp: /sessao-info — composição dos arquivos e limpeza de pre-keys.
    // Limpeza só roda com ?limpar=prekeys&confirmar=sim (evita acionamento acidental).
    if (reqPath.startsWith('/sessao-info')) {
        const u = new URL(req.url, 'http://x');
        const sessaoDir = path.join(DATA_DIR, 'sessao');
        const out = { sessaoDir, existe: fs.existsSync(sessaoDir) };
        if (out.existe) {
            let nomes = [];
            try { nomes = fs.readdirSync(sessaoDir); } catch {}
            const comp = {};
            for (const n of nomes) {
                const chave = n === 'creds.json'
                    ? 'creds'
                    : (n.match(/^(pre-key|session|sender-key|app-state-sync-key|app-state-sync-version|lid-mapping|device-list)/)?.[1] || 'outros');
                comp[chave] = (comp[chave] || 0) + 1;
            }
            out.totalArquivos = nomes.length;
            out.composicao = comp;
            // Agrupa os arquivos "outros" pelo prefixo (parte antes do 1º dígito) para
            // descobrir o tipo real que está inflando a pasta.
            const prefixosOutros = {};
            for (const n of nomes) {
                const eOutro = n !== 'creds.json'
                    && !/^(pre-key|session|sender-key|app-state-sync-key|app-state-sync-version|lid-mapping|device-list)/.test(n);
                if (eOutro) {
                    let pref = n.split(/\d/)[0];
                    if (!pref) pref = '(começa-com-dígito)';
                    prefixosOutros[pref] = (prefixosOutros[pref] || 0) + 1;
                }
            }
            out.prefixosOutros = prefixosOutros;
            if (u.searchParams.get('limpar') === 'sessao' && u.searchParams.get('confirmar') === 'sim') {
                const manter = parseInt(u.searchParams.get('manter') || '500', 10);
                out.limpeza = limparSessaoAntiga(manter);
                const totalApagado = Object.values(out.limpeza).reduce((s, x) => s + (x.apagados || 0), 0);
                registrarSucesso('Sessao', `Limpeza da sessão: ${totalApagado} arquivos apagados`);
            }
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(out, null, 2));
        return;
    }

    // Força re-busca dos grupos sem reiniciar o bot: /forcar-busca-grupos
    if (reqPath === '/forcar-busca-grupos') {
        if (!sockAtual || !sockAtual.user) {
            res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, erro: 'Bot sem conexão com o WhatsApp agora' }));
            return;
        }
        if (!buscarGruposAgora) {
            res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, erro: 'buscarGrupos não disponível (bot inicializando)' }));
            return;
        }
        buscarGruposAgora();
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, mensagem: 'Busca de grupos iniciada — aguarde alguns segundos e confira /grupos' }));
        return;
    }

    // Força reconexão sem apagar sessão: /forcar-reconexao
    // Útil quando o bot mostra "conectado" mas não processa mensagens (socket zumbi).
    if (reqPath === '/forcar-reconexao') {
        const socketEstavivo = !!(sockAtual && sockAtual.user);
        if (sockAtual) {
            try { sockAtual.end(new Error('reconexao-forcada')); } catch {}
            sockAtual = null;
        }
        botRodando = false;
        stats.status = 'reiniciando';
        registrarSucesso('Reconexão', `Reconexão forçada pelo painel (socket estava ${socketEstavivo ? 'vivo' : 'morto'})`);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<html><head><meta charset="utf-8"><meta http-equiv="refresh" content="6;url=/">
        <style>body{font-family:Arial,sans-serif;text-align:center;padding:60px;background:#1a1a2e;color:#eee}
        h2{color:#00ff88}</style></head>
        <body><h2>🔄 Reconexão iniciada!</h2>
        <p>Socket anterior estava ${socketEstavivo ? '<b style="color:#00ff88">vivo</b>' : '<b style="color:#ff4444">morto</b>'}.</p>
        <p>O bot vai reconectar em instantes <em>(sem apagar a sessão)</em>.</p>
        <p>Redirecionando para <a href="/" style="color:#00d4ff">o painel</a> em 6 segundos...</p></body></html>`);
        setTimeout(() => iniciarBot(), 1000);
        return;
    }

    // Diagnóstico de grupos: /grupos — mostra o status dos grupos configurados
    if (reqPath === '/grupos') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
            configurado: {
                origemNome: GRUPO_ORIGEM_NOME,
                destinoNome: GRUPO_DESTINO_NOME,
                avisoNome: GRUPO_AVISO_NOME,
            },
            encontrado: {
                origemNome: stats.grupos.origemNome || null,
                destinoNome: stats.grupos.destinoNome || null,
                avisoNome: stats.grupos.avisoNome || null,
            },
            cachedIds: {
                origemId: _cachedGrupos.origemId || null,
                destinoId: _cachedGrupos.destinoId || null,
                avisoId: _cachedGrupos.avisoId || null,
            },
            statusBot: stats.status,
        }, null, 2));
        return;
    }

    // Rota admin: /enviar-grupo8?msg=texto — envia mensagem avulsa no GRUPO 8
    if (req.url && req.url.startsWith('/enviar-grupo8')) {
        (async () => {
            try {
                if (!sockAtual || !sockAtual.user) {
                    res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
                    res.end(JSON.stringify({ ok: false, erro: 'Bot sem conexão com o WhatsApp' }));
                    return;
                }
                const grupoId = _cachedGrupos.destinoId;
                if (!grupoId) {
                    res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
                    res.end(JSON.stringify({ ok: false, erro: 'Grupo destino ainda não encontrado — aguarde alguns segundos' }));
                    return;
                }
                const params = new URL(req.url, 'http://x');
                const msg = params.searchParams.get('msg');
                if (!msg) {
                    res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
                    res.end(JSON.stringify({ ok: false, erro: 'Passe ?msg=texto na URL' }));
                    return;
                }
                await sockAtual.sendMessage(grupoId, { text: decodeURIComponent(msg) });
                res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify({ ok: true }));
            } catch (err) {
                res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify({ ok: false, erro: err.message }));
            }
        })();
        return;
    }

    // Painel principal
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache, no-store' });
    if (ultimoQR) {
        const qrDataUrl = await QRCode.toDataURL(ultimoQR);
        res.end(gerarHtmlStatus(qrDataUrl));
    } else {
        res.end(gerarHtmlStatus(null));
    }
    } catch (err) {
        registrarErro('HTTP', err.message);
        if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        }
        try { res.end('Erro interno'); } catch {}
    }
}).listen(process.env.PORT || 3000, () => {
    console.log('🌐 Painel de monitoramento rodando na porta ' + (process.env.PORT || 3000));
});

// Keep-alive: pinga o próprio /health a cada 10 minutos para não adormecer no Render.com.
// Sempre usa localhost — evita round-trip desnecessário pelo CDN externo.
setInterval(async () => {
    const url = `http://localhost:${process.env.PORT || 3000}`;
    try {
        await axios.get(`${url}/health`, { timeout: 10000, validateStatus: () => true });
    } catch (err) {
        console.warn(`⚠️  Keep-alive falhou: ${err.message}`);
    }
}, 10 * 60 * 1000);

// Log horário de stats no stdout — útil para acompanhar via Render.com logs.
setInterval(() => {
    const uptime = Math.floor((Date.now() - new Date(stats.iniciadoEm)) / 3600000);
    console.log(
        `📊 [STATS HORA] status=${stats.status} | uptime=${uptime}h | ` +
        `recebidas=${stats.mensagensRecebidas} | reencaminhadas=${stats.mensagensReencaminhadas} | ` +
        `igOK=${stats.instagramPostado} | igFalha=${stats.instagramFalha} | ` +
        `reconexoes=${stats.reconexoes} | sessaoArqs=${contarArquivosSessao()}`
    );
}, 60 * 60 * 1000);

// Watchdog: detecta bot parado sem reconexão agendada e força restart.
// Cobre edge cases onde botRodando fica false mas nenhum setTimeout foi criado.
setInterval(() => {
    if (stats.status !== 'conectado' && !botRodando) {
        registrarErro('Watchdog', 'Bot parado sem reconexão pendente — forçando restart');
        iniciarBot().catch(err => {
            registrarErro('Watchdog', err.message);
            botRodando = false;
        });
    }
}, 5 * 60 * 1000);

// =============================================
//  CONFIGURAÇÃO
// =============================================
// Tudo configurável por variável de ambiente, com fallback para o valor atual:
// trocar de grupo/acréscimo/horário não exige mais mexer no código.
const _envInt = (v, def) => { const n = parseInt(v, 10); return Number.isNaN(n) ? def : n; };
const GRUPO_ORIGEM_NOME   = process.env.GRUPO_ORIGEM_NOME  || 'Ronei repasse';
const GRUPO_DESTINO_NOME  = process.env.GRUPO_DESTINO_NOME || 'MINAS BRASIL REPASSE GRUPO 8';
const GRUPO_AVISO_NOME    = process.env.GRUPO_AVISO_NOME   || 'MINAS BRASIL REPASSE GRUPO 8';
const ACRESCIMO           = _envInt(process.env.ACRESCIMO, 2000);
const HORA_AVISO          = _envInt(process.env.HORA_AVISO, 9);   // hora BRT do aviso matinal (padrão: 9h30 BRT; configure HORA_AVISO=6 no Render para 06:30 BRT)
const MINUTO_AVISO        = _envInt(process.env.MINUTO_AVISO, 30);
const HORAS_SEM_MSG_ALERTA = _envInt(process.env.HORAS_SEM_MSG_ALERTA, 3); // alerta se bot conectado mas sem msg por X horas no horário comercial
// =============================================
console.log(`⚙️  Config: ACRESCIMO=+R$${ACRESCIMO.toLocaleString('pt-BR')} | Aviso=${HORA_AVISO}h${String(MINUTO_AVISO).padStart(2,'0')} BRT | Origem="${GRUPO_ORIGEM_NOME}" | Destino="${GRUPO_DESTINO_NOME}" | Aviso="${GRUPO_AVISO_NOME}"`);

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

function ajustarPrecos(texto) {
    // Passo 1: números formatados com separador de milhar (50.000 ou 50,000)
    let result = texto.replace(/(R\$\s?)?(\d{1,3}(?:[.,]\d{3})+)(\s*km\b)?/gi, (match, prefixo, valorStr, kmSufixo) => {
        if (kmSufixo && !prefixo) return match; // quilometragem sem R$: não ajusta
        const limpo  = valorStr.replace(/\./g, '').replace(',', '.');
        const numero = parseFloat(limpo);
        if (isNaN(numero)) return match;
        const novo    = numero + ACRESCIMO;
        const novoStr = novo.toLocaleString('pt-BR', { minimumFractionDigits: 0, maximumFractionDigits: 0 });
        return (prefixo || '') + novoStr + (kmSufixo || '');
    });
    // Passo 2: valores sem separador mas com R$ explícito (ex: R$ 50000)
    result = result.replace(/R\$\s*(\d{5,7})\b/gi, (match, valorStr) => {
        const numero = parseInt(valorStr, 10);
        if (isNaN(numero)) return match;
        const novo    = numero + ACRESCIMO;
        const novoStr = novo.toLocaleString('pt-BR', { minimumFractionDigits: 0, maximumFractionDigits: 0 });
        return 'R$ ' + novoStr;
    });
    return result;
}

// Handle global — cancelado e recriado a cada reconexão para evitar timers duplicados
let timerAvisoMatinal = null;
let _avisoMatinalPendente = null; // { grupoAvisoId, agendadoEm } — disparo perdido por desconexão

function agendarAvisoMatinal(sock, grupoAvisoId) {
    if (timerAvisoMatinal) {
        clearTimeout(timerAvisoMatinal);
        timerAvisoMatinal = null;
    }

    // Calcula o próximo disparo em horário de Brasília (America/Sao_Paulo),
    // para que HORA_AVISO=6 signifique 6h BRT independente do TZ do servidor
    // (Render roda em UTC — sem isso o aviso disparava às 3h30 BRT com HORA_AVISO=6).
    const agora  = new Date();
    const nowSP  = new Date(agora.toLocaleString('en-US', { timeZone: 'America/Sao_Paulo', hour12: false }));
    const alvo   = new Date(nowSP);
    alvo.setHours(HORA_AVISO, MINUTO_AVISO, 0, 0);
    if (alvo <= nowSP) alvo.setDate(alvo.getDate() + 1);

    // offsetMs: diferença entre o UTC real e o "pseudo-local" SP criado pelo toLocaleString
    const offsetMs = agora - nowSP;
    const ms = (alvo.getTime() + offsetMs) - agora.getTime();

    const horas   = Math.floor(ms / 3600000);
    const minutos = Math.floor((ms % 3600000) / 60000);
    console.log(`⏰ Aviso matinal agendado para ${alvo.toLocaleString('pt-BR')} BRT (em ${horas}h ${minutos}min)`);

    timerAvisoMatinal = setTimeout(async () => {
        timerAvisoMatinal = null;
        try {
            const s = sockAtual;
            if (!s || !s.user) {
                registrarErro('Aviso Matinal', 'Bot desconectado no momento do disparo — tentará ao reconectar');
                _avisoMatinalPendente = { grupoAvisoId, agendadoEm: new Date().toISOString() };
            } else {
                await s.sendMessage(grupoAvisoId, { text: TEXTO_AVISO });
                stats.ultimoAvisoMatinal = new Date().toLocaleString('pt-BR');
                registrarSucesso('Aviso Matinal', 'Enviado com sucesso!');
                _avisoMatinalPendente = null;
            }
        } catch (err) {
            registrarErro('Aviso Matinal', err.message);
        }
        agendarAvisoMatinal(sock, grupoAvisoId);
    }, ms);
}

let botRodando = false;

// Auto-recuperacao (bug da Falha #3, 30/07): quando a sessao morre, o WhatsApp
// fecha a conexao em loop SEM disparar "loggedOut", e o bot reconectava pra
// sempre (7.573x) sem nunca pedir um QR novo. Contamos as falhas SEGUIDAS (sem
// chegar a conectar): passando do limite, a sessao e' dada como morta -> apaga
// e gera QR sozinho. Uma conexao bem-sucedida zera o contador.
let falhasConsecutivas = 0;
const MAX_FALHAS_ANTES_RESET = 15;
// "Geracao" do socket: cada iniciarBot cria uma nova. Timers de sockets antigos
// (ex: buscarGrupos) comparam com ela e param, em vez de virar zumbis eternos.
let geracaoBot = 0;

// Rastreia quando a sessao morreu e precisou de QR, para alertar apos reconectar.
let horarioQRNecessario = null;

// Sessao dada como morta: apaga os arquivos e reinicia limpo -> gera novo QR.
function apagarSessaoEReiniciar() {
    try {
        const sessaoDir = path.join(DATA_DIR, 'sessao');
        if (fs.existsSync(sessaoDir)) {
            for (const f of fs.readdirSync(sessaoDir)) {
                try { fs.unlinkSync(path.join(sessaoDir, f)); } catch {}
            }
        }
        registrarErro('Conexão', 'Sessão apagada automaticamente — escaneie o novo QR em /qr');
    } catch (err) {
        registrarErro('AutoReset', err.message);
    }
    horarioQRNecessario = horarioQRNecessario || new Date(); // marca inicio da indisponibilidade
    ultimoQR = null;
    botRodando = false;
    stats.grupos = { origemNome: null, destinoNome: null, avisoNome: null };
    // Aguarda 3min antes de gerar novo QR — evita rate limiting do WhatsApp (cód 405)
    // causado por reconexões muito rápidas em sequência.
    const msEspera = 3 * 60 * 1000;
    console.log(`⏳ Cooldown de ${msEspera / 60000}min antes de reiniciar (anti rate-limit 405)...`);
    setTimeout(iniciarBot, msEspera);
}

async function iniciarBot() {
    if (botRodando) return;
    botRodando = true;
    const minhaGeracao = ++geracaoBot;
    let state, saveCreds;
    try {
        ({ state, saveCreds } = await useMultiFileAuthState(path.join(DATA_DIR, 'sessao')));
    } catch (err) {
        registrarErro('Sessão/Boot', `Falha ao carregar estado da sessão: ${err.message}`);
        botRodando = false;
        setTimeout(iniciarBot, 5000);
        return;
    }

    let sock;
    try {
        sock = makeWASocket({
            auth: state,
            logger: pino({ level: 'silent' }),
            printQRInTerminal: false,
            keepAliveIntervalMs: 10000,
        });
    } catch (err) {
        registrarErro('Sessão/Socket', `Falha ao criar socket Baileys: ${err.message}`);
        botRodando = false;
        setTimeout(iniciarBot, 5000);
        return;
    }
    sockAtual = sock;

    // Guarda de segurança: se em 2min nenhum connection.update disparar (open/close/qr),
    // o socket pode estar travado — desbloqueamos botRodando para o watchdog reiniciar.
    let _connTimer = setTimeout(() => {
        if (minhaGeracao !== geracaoBot || stats.status === 'conectado') return;
        registrarErro('Boot/Timeout', 'Nenhum connection.update em 2min — desbloqueando botRodando para reconexão');
        botRodando = false;
        try { sock.end(new Error('conn-timeout')); } catch {}
        setTimeout(iniciarBot, 5000);
    }, 2 * 60 * 1000);

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
        if (qr) {
            clearTimeout(_connTimer); // QR recebido — usuário precisa de tempo pra escanear
            ultimoQR = qr;
            stats.status = 'aguardando_qr';
            console.log('\n📱 Acesse a URL do serviço no Render para escanear o QR Code!\n');
            qrcode.generate(qr, { small: true });
        }
        if (connection === 'open') {
            clearTimeout(_connTimer);
            ultimoQR = null;
            stats.status = 'conectado';
            stats.ultimaConexao = new Date().toISOString();
            falhasConsecutivas = 0;            // reconectou: zera o contador de falhas
            _destinoAlertaCache = null;        // força re-resolução do JID com o novo socket
            console.log('\n✅ Bot conectado!\n');
            // Avisa se foi um reinício por deploy — para checar manualmente o grupo do Ronei.
            try {
                if (fs.existsSync(ARQUIVO_REINICIO)) {
                    const r = JSON.parse(fs.readFileSync(ARQUIVO_REINICIO, 'utf8'));
                    fs.unlinkSync(ARQUIVO_REINICIO);
                    const idadeSec = (Date.now() - r.ts) / 1000;
                    if (idadeSec < 300) { // só avisa se reiniciou há menos de 5 min
                        setTimeout(async () => {
                            try {
                                await enviarAlerta(
                                    `🔄 *Bot reiniciou (atualização/deploy)*\n\n` +
                                    `Ficou ~1–3 min offline enquanto o deploy rodava.\n` +
                                    `Verificar se o Ronei postou algum carro nesse período.`
                                );
                            } catch (e) { registrarErro('AlertaDeploy', e.message); }
                        }, 6000);
                    }
                }
            } catch {}
            // Alerta se voltou após uma parada com QR exigido (perdemos anúncios).
            if (horarioQRNecessario) {
                const ms = Date.now() - horarioQRNecessario;
                if (ms > 30 * 60 * 1000) {
                    const h  = Math.floor(ms / 3_600_000);
                    const m  = Math.floor((ms % 3_600_000) / 60_000);
                    const desde = horarioQRNecessario.toLocaleString('pt-BR', {
                        timeZone: 'America/Sao_Paulo',
                        day: '2-digit', month: '2-digit',
                        hour: '2-digit', minute: '2-digit',
                    });
                    const duracao = h > 0 ? `${h}h${m > 0 ? m + 'min' : ''}` : `${m}min`;
                    setTimeout(async () => {
                        try {
                            await enviarAlerta(
                                `🚨 *Bot voltou após ficar offline*\n\n` +
                                `Ficou desconectado por *${duracao}* (desde ${desde}).\n\n` +
                                `A sessão do WhatsApp morreu e precisou de QR Code para voltar.\n\n` +
                                `⚠️ Verificar se o Ronei postou algum carro nesse período e reencaminhar manualmente.`
                            );
                        } catch (e) { registrarErro('AlertaQR', e.message); }
                    }, 5000);
                }
                horarioQRNecessario = null;
            }
            setTimeout(buscarGrupos, 3000);
        }
        if (connection === 'close') {
            clearTimeout(_connTimer);
            // Encerramento gracioso (SIGTERM): não loga erro nem agenda reconexão
            if (_sigtermCalled) {
                console.log('📴 Conexão encerrada graciosamente (shutdown)');
                botRodando = false;
                if (sockAtual === sock) sockAtual = null;
                return;
            }
            // Socket de geração antiga fechou após nova já ter sido criada — ignora
            if (minhaGeracao !== geracaoBot) {
                console.log(`🔕 connection.close ignorado: geração ${minhaGeracao} vs atual ${geracaoBot}`);
                return;
            }
            stats.status = 'desconectado';
            stats.ultimaDesconexao = new Date().toISOString();
            botRodando = false;
            if (sockAtual === sock) sockAtual = null;
            const codigoSaida = lastDisconnect?.error?.output?.statusCode;
            const reiniciar = codigoSaida !== DisconnectReason.loggedOut;
            console.log(`Conexão encerrada (código ${codigoSaida}, erro: ${lastDisconnect?.error?.message || 'sem mensagem'}). Reiniciando: ${reiniciar}`);
            if (reiniciar) {
                stats.reconexoes++;
                falhasConsecutivas++;
                if (falhasConsecutivas >= MAX_FALHAS_ANTES_RESET) {
                    // Muitas falhas seguidas sem conectar = sessao morta.
                    // Apaga e gera QR sozinho, em vez de remar pra sempre.
                    registrarErro('Conexão', `${falhasConsecutivas} falhas seguidas — sessão parece morta. Apagando p/ gerar novo QR.`);
                    falhasConsecutivas = 0;
                    apagarSessaoEReiniciar();
                } else {
                    // Backoff: espera cresce com as falhas (ate 60s) p/ nao martelar.
                    const espera = Math.min(8000 * falhasConsecutivas, 60000);
                    registrarErro('Conexão', `Desconectado (cód ${codigoSaida}). Reconectando (tentativa ${stats.reconexoes}, ${falhasConsecutivas}ª seguida em ${espera / 1000}s)...`);
                    setTimeout(iniciarBot, espera);
                }
            } else {
                // loggedOut: sessão revogada pelo WhatsApp (aparelho removido, sessão expirada).
                // Limpa os arquivos de sessão e gera novo QR automaticamente — sem isso o bot
                // ficaria morto até alguém visitar /reset-sessao manualmente.
                registrarErro('Conexão', 'Deslogado pelo WhatsApp (loggedOut) — limpando sessão e gerando novo QR em /qr');
                falhasConsecutivas = 0;
                apagarSessaoEReiniciar();
            }
        }
    });

    let grupoOrigemId  = _cachedGrupos.origemId  || null;
    let grupoDestinoId = _cachedGrupos.destinoId || null;
    let grupoAvisoId   = _cachedGrupos.avisoId   || null;
    let _6hTimerAgendado = false; // evita duplicar o timer de re-verificação quando há retries

    let _buscarGruposEmAndamento = false;
    async function buscarGrupos() {
        if (minhaGeracao !== geracaoBot) return;   // socket obsoleto — nao vira zumbi
        if (_buscarGruposEmAndamento) return;      // evita chamadas concorrentes (reconexão + /forcar-busca-grupos)
        _buscarGruposEmAndamento = true;
        try {
            // Reseta os nomes antes da busca: se um grupo foi renomeado/removido,
            // o painel deve mostrar "NÃO ENCONTRADO" e não o nome antigo.
            // Os IDs (grupoOrigemId etc.) mantêm o valor em cache para não parar
            // de processar mensagens durante retries — só os nomes no painel são zerados.
            stats.grupos.origemNome  = null;
            stats.grupos.destinoNome = null;
            stats.grupos.avisoNome   = null;

            let _fetchGruposTimer;
            const grupos = await Promise.race([
                sock.groupFetchAllParticipating().finally(() => clearTimeout(_fetchGruposTimer)),
                new Promise((_, reject) => { _fetchGruposTimer = setTimeout(() => reject(new Error('timeout 30s em groupFetchAllParticipating')), 30000); }),
            ]);
            for (const [id, info] of Object.entries(grupos)) {
                const nome = info.subject.toLowerCase();
                if (nome.includes(GRUPO_ORIGEM_NOME.toLowerCase()))  { grupoOrigemId  = id; stats.grupos.origemNome  = info.subject; registrarSucesso('Grupos', 'Origem:  ' + info.subject); }
                if (nome.includes(GRUPO_DESTINO_NOME.toLowerCase())) { grupoDestinoId = id; stats.grupos.destinoNome = info.subject; registrarSucesso('Grupos', 'Destino: ' + info.subject); }
                if (nome.includes(GRUPO_AVISO_NOME.toLowerCase()))   { grupoAvisoId   = id; stats.grupos.avisoNome   = info.subject; registrarSucesso('Grupos', 'Aviso:   ' + info.subject); }
            }
            const grupoFaltando = [];
            if (!stats.grupos.origemNome)  { registrarErro('Grupos', 'ORIGEM não encontrado: '  + GRUPO_ORIGEM_NOME);  grupoFaltando.push(`ORIGEM (${GRUPO_ORIGEM_NOME})`); }
            if (!stats.grupos.destinoNome) { registrarErro('Grupos', 'DESTINO não encontrado: ' + GRUPO_DESTINO_NOME); grupoFaltando.push(`DESTINO (${GRUPO_DESTINO_NOME})`); }
            if (!stats.grupos.avisoNome)   { registrarErro('Grupos', 'AVISO não encontrado: '   + GRUPO_AVISO_NOME);   grupoFaltando.push(`AVISO (${GRUPO_AVISO_NOME})`); }
            if (grupoFaltando.length) {
                alertarGrupoFaltando(grupoFaltando);
                // Só faz retry curto (30s) se ORIGEM ou DESTINO estiver faltando.
                // Se só o AVISO falta, o check periódico de 6h já cobre — sem isso o bot
                // fica chamando buscarGrupos a cada 30s indefinidamente se AVISO nunca aparecer.
                const critico = grupoFaltando.some(g => g.startsWith('ORIGEM') || g.startsWith('DESTINO'));
                if (critico && minhaGeracao === geracaoBot && stats.status === 'conectado') setTimeout(buscarGrupos, 30000);
            }

            if (grupoOrigemId && grupoDestinoId) {
                _cachedGrupos = {
                    origemId: grupoOrigemId, destinoId: grupoDestinoId, avisoId: grupoAvisoId,
                    origemNome: stats.grupos.origemNome || _cachedGrupos.origemNome || null,
                    destinoNome: stats.grupos.destinoNome || _cachedGrupos.destinoNome || null,
                    avisoNome: stats.grupos.avisoNome || _cachedGrupos.avisoNome || null,
                };
                salvarGrupos(_cachedGrupos);
                // Re-verifica grupos a cada 6h para detectar renomeação ou remoção do bot
                // sem precisar de reconexão (falha silenciosa mais comum em prod).
                // Flag evita criar múltiplos timers quando buscarGrupos é chamada em retries.
                if (!_6hTimerAgendado) {
                    _6hTimerAgendado = true;
                    setTimeout(() => {
                        _6hTimerAgendado = false;
                        if (minhaGeracao === geracaoBot && stats.status === 'conectado') {
                            console.log('🔍 Re-verificando grupos (check periódico 6h)...');
                            buscarGrupos();
                        }
                    }, 6 * 60 * 60 * 1000);
                }
            }

            if (grupoAvisoId) {
                agendarAvisoMatinal(sock, grupoAvisoId);
                // Aviso perdido por desconexão: reenvia se ainda dentro da janela de 2h
                if (_avisoMatinalPendente) {
                    const atrasado = Date.now() - new Date(_avisoMatinalPendente.agendadoEm).getTime();
                    if (atrasado <= 2 * 60 * 60 * 1000) {
                        sock.sendMessage(grupoAvisoId, { text: TEXTO_AVISO })
                            .then(() => { stats.ultimoAvisoMatinal = new Date().toLocaleString('pt-BR'); registrarSucesso('Aviso Matinal', `Aviso atrasado enviado (${Math.floor(atrasado / 60000)}min de atraso)`); })
                            .catch(err => registrarErro('Aviso Matinal', `Falhou ao reenviar aviso atrasado: ${err.message}`));
                    }
                    _avisoMatinalPendente = null;
                }
            }
        } catch (err) {
            registrarErro('buscarGrupos', err.message);
            // Só retenta se ainda estamos na mesma geração E conectados.
            // Sem a segunda condição, o retry dispararia contra um socket já fechado
            // (durante uma reconexão), gerando erros desnecessários nos logs.
            if (minhaGeracao === geracaoBot && stats.status === 'conectado') setTimeout(buscarGrupos, 10000);
        } finally {
            _buscarGruposEmAndamento = false;
        }
    }
    buscarGruposAgora = buscarGrupos; // exposta para o endpoint /forcar-busca-grupos

    // Tenta enviar ao GRUPO 8 com até 3 tentativas + backoff.
    // Se tudo falhar, alerta o Douglas para encaminhar manualmente.
    async function enviarComRetry(payload, previewTexto) {
        let ultimoErro;
        for (let t = 1; t <= 3; t++) {
            try {
                return await sock.sendMessage(grupoDestinoId, payload);
            } catch (e) {
                ultimoErro = e;
                if (t < 3) {
                    registrarErro('Envio/Retry', `tentativa ${t}: ${e.message}`);
                    await new Promise(r => setTimeout(r, 4000 * t));
                }
            }
        }
        registrarErro('Envio/Falha', `GRUPO 8 nao recebeu (3x): ${previewTexto.slice(0, 60)}`);
        enviarAlerta(
            `⚠️ *Carro NÃO foi pro GRUPO 8*\n\nBot tentou 3 vezes e falhou. Encaminhe manualmente:\n\n${previewTexto.slice(0, 120)}`
        ).catch(e => registrarErro('AlertaEnvio', e.message));
        throw ultimoErro;
    }

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
        if (type !== 'notify') return;

        for (const msg of messages) {
            const _msgId = msg.key?.id;
            if (_msgId && msgIdsProcessados.has(_msgId)) { console.log(`⚠️ Msg duplicada ignorada: ${_msgId}`); continue; }
            try {
                // Comando "SIM N" do Douglas: aprova o impulsionamento do carro N.
                // Vem ANTES do filtro fromMe de proposito: quando o bot roda no PROPRIO
                // numero do Douglas, a resposta dele no chat "consigo mesmo" chega como
                // fromMe=true e seria descartada. As msgs que o bot envia (pacote/resposta)
                // tambem batem aqui, mas nao casam a regex do "SIM N", entao sao ignoradas.
                if (ehDoDouglas(msg.key.remoteJid)) {
                    const t = (msg.message?.conversation || msg.message?.extendedTextMessage?.text || '').trim();
                    const m = t.match(/^sim\s*(\d+)[.!?]?$/i);
                    if (m) {
                        registrarSucesso('Ads', `Recebi "SIM ${m[1]}" do Douglas — subindo o anuncio`);
                        const resposta = await adsAprovar(Number(m[1]));
                        try { await enviarAlerta(resposta); } catch (e) { registrarErro('Ads/Aprovar', e.message); }
                    }
                    continue;   // mensagem do Douglas nao segue pro fluxo dos grupos
                }

                if (msg.key.fromMe) continue;
                if (!grupoOrigemId || msg.key.remoteJid !== grupoOrigemId) continue;
                if (!grupoDestinoId) {
                    registrarErro('Mensagem', 'grupoDestinoId ainda não resolvido — mensagem ignorada (aguardando buscarGrupos)');
                    continue;
                }

                // Ignora mensagens de protocolo do Baileys/WhatsApp — não são anúncios de veículos
                // (recibos de leitura, reações, distribuição de chaves Signal, atualizações de enquete)
                const _msgTipo = msg.message ? Object.keys(msg.message)[0] : null;
                if (!_msgTipo || ['protocolMessage', 'reactionMessage', 'senderKeyDistributionMessage',
                                   'messageContextInfo', 'pollUpdateMessage'].includes(_msgTipo)) continue;

                stats.mensagensRecebidas++;

                const texto = msg.message?.conversation
                    || msg.message?.extendedTextMessage?.text
                    || msg.message?.imageMessage?.caption
                    || msg.message?.videoMessage?.caption
                    || msg.message?.documentMessage?.caption
                    || '';

                stats.ultimaMensagem   = new Date().toLocaleTimeString('pt-BR') + ' — ' + texto.slice(0, 50);
                stats.ultimaMensagemEm = new Date().toISOString();

                const textoLower  = texto.toLowerCase();
                const isVendido   = /\bvendido\b/.test(textoLower)   && !/(não|nao)\s+(?:\S+\s+){0,3}\bvendido\b/.test(textoLower);
                const isReservado = /\breservado\b/.test(textoLower) && !/(não|nao)\s+(?:\S+\s+){0,3}\breservado\b/.test(textoLower);

                // ── VENDIDO / RESERVADO ──────────────────────────────────────
                // Só processa como VENDIDO/RESERVADO se a mensagem citar um anúncio (stanzaId)
                // OU for texto curto (< 40 chars) — evita falso positivo em anúncios que contêm
                // "vendido" na descrição do carro (ex: "histórico: nunca vendido antes").
                const _stanzaIdVendido =
                    msg.message?.extendedTextMessage?.contextInfo?.stanzaId ||
                    msg.message?.imageMessage?.contextInfo?.stanzaId ||
                    msg.message?.videoMessage?.contextInfo?.stanzaId;
                if ((isVendido || isReservado) && !_stanzaIdVendido && texto.trim().length >= 40) {
                    console.log(`⚠️ VENDIDO/RESERVADO ignorado: texto longo (${texto.length} chars) sem citação`);
                }
                if ((isVendido || isReservado) && (_stanzaIdVendido || texto.trim().length < 40)) {
                    const status = isVendido ? '🚫 *VENDIDO*' : '⏳ *RESERVADO*';
                    const stanzaIdCitado = _stanzaIdVendido;
                    const descricao = texto.replace(/vendido|reservado/gi, '').trim();
                    const legendaStatus = descricao ? `${status}\n${descricao}` : status;

                    // PRINCIPAL: marca "em cima" do anúncio do veículo já postado no GRUPO 8
                    // (responde a mensagem do carro com o status, SEM reenviar a foto).
                    let marcou = false;
                    if (stanzaIdCitado) {
                        const ref = postsGrupo8.get(stanzaIdCitado);
                        if (ref?.quoted) {
                            try {
                                await sock.sendMessage(grupoDestinoId, { text: legendaStatus }, { quoted: ref.quoted });
                                marcou = true;
                                console.log(`🏷️  ${status} marcado em cima do anúncio (sem reenviar foto)`);
                            } catch (err) {
                                registrarErro('Vendido/Reply', err.message);
                            }
                        }
                    }

                    // FALLBACK: anúncio original não encontrado (carro antigo, ou bot reiniciado).
                    // Mantém o comportamento antigo de reenviar a foto, para nunca deixar sem marcação.
                    if (!marcou) {
                        const motivo = !stanzaIdCitado ? 'sem citação' : `stanzaId ${stanzaIdCitado} não mapeado`;
                        console.log(`⚠️  VENDIDO/RESERVADO sem match (${motivo}) — usando fallback com reenvio de mídia`);
                        const temMidia = msg.message?.imageMessage || msg.message?.videoMessage;
                        const msgCitada = msg.message?.extendedTextMessage?.contextInfo?.quotedMessage;
                        const temMidiaCitada = msgCitada?.imageMessage || msgCitada?.videoMessage;

                        if (temMidia) {
                            const buffer    = await downloadComTimeout(msg, 'buffer', {}, { logger: pino({ level: 'silent' }), reuploadRequest: sock.updateMediaMessage });
                            const tipoMidia = msg.message.imageMessage ? 'image' : 'video';
                            const mimetype  = msg.message[tipoMidia + 'Message']?.mimetype || 'image/jpeg';
                            await sock.sendMessage(grupoDestinoId, { [tipoMidia]: buffer, mimetype, caption: legendaStatus });
                        } else if (temMidiaCitada) {
                            const tipoMidia = msgCitada.imageMessage ? 'image' : 'video';
                            const mimetype  = msgCitada[tipoMidia + 'Message']?.mimetype || 'image/jpeg';
                            const chaveMsg  = { id: stanzaIdCitado, remoteJid: msg.key.remoteJid, fromMe: false };
                            const buffer    = await downloadComTimeout(
                                { message: msgCitada, key: chaveMsg }, 'buffer', {},
                                { logger: pino({ level: 'silent' }), reuploadRequest: sock.updateMediaMessage }
                            );
                            await sock.sendMessage(grupoDestinoId, { [tipoMidia]: buffer, mimetype, caption: legendaStatus });
                        } else {
                            await sock.sendMessage(grupoDestinoId, { text: legendaStatus });
                        }
                    }

                    // Marca VENDIDO no Instagram se tiver o postId mapeado
                    if (isVendido && stanzaIdCitado) {
                        registrarVendaAds(stanzaIdCitado); // aprendizado: registra tempo ate a venda
                        await marcarVendidoNoInstagram(stanzaIdCitado);
                    }

                    stats.mensagensReencaminhadas++;
                    stats.diaReencaminhadas++;
                    console.log(`📢 Status reencaminhado: ${status}`);
                    continue;
                }

                // ── ANÚNCIO NORMAL ───────────────────────────────────────────
                const textoAjustado = ajustarPrecos(texto);
                const temMidia = msg.message?.imageMessage || msg.message?.videoMessage || msg.message?.documentMessage;

                let enviada;
                if (temMidia) {
                    const tipoMidia = msg.message.imageMessage ? 'image' : msg.message.videoMessage ? 'video' : 'document';
                    let buffer;
                    try {
                        buffer = await downloadComTimeout(msg, 'buffer', {}, { logger: pino({ level: 'silent' }), reuploadRequest: sock.updateMediaMessage });
                    } catch (downloadErr) {
                        // Download falhou: envia texto puro como fallback para não perder o carro
                        registrarErro('Download/Fallback', `Mídia não baixou — enviando texto puro: ${downloadErr.message}`);
                        if (textoAjustado.trim()) enviada = await enviarComRetry({ text: textoAjustado }, textoAjustado);
                    }
                    if (buffer) {
                        const mimeDefault = tipoMidia === 'document' ? 'application/octet-stream' : 'image/jpeg';
                        const mimetype    = msg.message[tipoMidia + 'Message']?.mimetype || mimeDefault;
                        const payloadEnvio = { [tipoMidia]: buffer, mimetype, caption: textoAjustado };
                        if (tipoMidia === 'document') payloadEnvio.fileName = msg.message.documentMessage?.fileName || 'documento';
                        enviada = await enviarComRetry(payloadEnvio, textoAjustado || tipoMidia);
                    }
                    if (enviada) {
                        registrarPostGrupo8(msg.key.id, enviada, textoAjustado);
                        stats.mensagensReencaminhadas++;
                        stats.diaReencaminhadas++;
                        // Posta no Instagram SOMENTE se NÃO for redução de preço e mídia baixou
                        if (buffer && (tipoMidia === 'image' || tipoMidia === 'video')) {
                            if (isAnuncioAbaixouPreco(textoAjustado)) {
                                console.log('💲 Redução de preço detectada — NÃO postando no Instagram');
                                stats.anunciosAbaixouPreco++;
                                stats.diaAnunciosAbaixouPreco++;
                            } else {
                                const stanzaId = msg.key.id;
                                const legendaIG = formatarLegendaInstagram(textoAjustado);
                                if (tipoMidia === 'image') {
                                    const bufferIG = await prepararImagemInstagram(buffer);
                                    enviarMidiaParaMake(bufferIG, legendaIG, stanzaId, 'image');
                                } else {
                                    enviarMidiaParaMake(buffer, legendaIG, stanzaId, 'video');
                                }
                            }
                        }
                    }
                } else if (textoAjustado.trim()) {
                    enviada = await enviarComRetry({ text: textoAjustado }, textoAjustado);
                    if (enviada) {
                        registrarPostGrupo8(msg.key.id, enviada, textoAjustado);
                        stats.mensagensReencaminhadas++;
                        stats.diaReencaminhadas++;
                    }
                }

                // Só marca como processado após envio bem-sucedido (evita perder carro em caso de falha)
                if (enviada && _msgId) {
                    msgIdsProcessados.add(_msgId);
                    if (msgIdsProcessados.size > 500) {
                        const recentes = [...msgIdsProcessados].slice(-400);
                        msgIdsProcessados.clear();
                        for (const id of recentes) msgIdsProcessados.add(id);
                    }
                }

                console.log(`📨 Reencaminhado: "${texto.slice(0, 60)}"`);
            } catch (err) {
                registrarErro('Mensagem', err.message);
            }
        }
    });
}

// Encerramento gracioso no Render (SIGTERM antes de cada novo deploy).
// Fecha o socket sem fazer logout — a sessão salva no disco é reutilizada
// na próxima inicialização, evitando um QR desnecessário.
let _sigtermCalled = false;
const ARQUIVO_REINICIO = path.join(DATA_DIR, 'ultimo_reinicio.json');

process.on('SIGTERM', () => {
    if (_sigtermCalled) return;
    _sigtermCalled = true;
    console.log('📴 SIGTERM recebido — encerrando graciosamente...');
    stats.status = 'encerrando';
    if (sockAtual) { try { sockAtual.end(undefined); } catch {} }
    try { fs.writeFileSync(MSGS_PROCESSADAS_FILE, JSON.stringify({ ts: Date.now(), ids: [...msgIdsProcessados] })); } catch {}
    // Marca que foi um deploy/reinicialização planejada (não queda) — lido na próxima subida
    try { fs.writeFileSync(ARQUIVO_REINICIO, JSON.stringify({ ts: Date.now(), motivo: 'deploy' })); } catch {}
    salvarInstagramPosts();
    salvarPostsGrupo8();
    setTimeout(() => process.exit(0), 2000);
});

// Captura erros não tratados para evitar queda silenciosa do processo.
process.on('uncaughtException', err => {
    registrarErro('Processo', `uncaughtException: ${err.message}`);
    // Garante que botRodando nao fique preso como true apos erro durante inicializacao
    if (stats.status !== 'conectado') botRodando = false;
    try { fs.writeFileSync(MSGS_PROCESSADAS_FILE, JSON.stringify({ ts: Date.now(), ids: [...msgIdsProcessados] })); } catch {}
});
process.on('unhandledRejection', reason => {
    const tipo = reason instanceof Error ? reason.name : typeof reason;
    const msg = reason instanceof Error ? (reason.stack || reason.message) : String(reason);
    registrarErro('Processo', `unhandledRejection [${tipo}]: ${msg}`);
    if (stats.status !== 'conectado') botRodando = false;
    try { fs.writeFileSync(MSGS_PROCESSADAS_FILE, JSON.stringify({ ts: Date.now(), ids: [...msgIdsProcessados] })); } catch {}
});

iniciarBot().catch(err => {
    registrarErro('Boot', err.message);
    botRodando = false;
    setTimeout(iniciarBot, 5000);
});
