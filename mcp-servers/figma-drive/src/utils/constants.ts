import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';

export const FIGMA_API_BASE = 'https://api.figma.com/v1';
export const DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3';
export const DRIVE_UPLOAD_BASE = 'https://www.googleapis.com/upload/drive/v3';

export const DEFAULT_OUTPUT = join(tmpdir(), 'figma_exports');
export const DEFAULT_SCALE = 1;
export const DEFAULT_BATCH_SIZE = 5;

/** Pasta de config do designer: ~/.stark-export/ */
export const CONFIG_DIR = join(homedir(), '.stark-export');

/** Valor de env não resolvido pelo Claude Code chega como "${VAR}" — tratar como vazio. */
function cleanEnv(value: string | undefined): string | undefined {
  if (!value || value.startsWith('${')) return undefined;
  return value;
}

export function getFigmaToken(): string {
  const fromEnv = cleanEnv(process.env.FIGMA_TOKEN);
  if (fromEnv) return fromEnv;

  const configPath = join(CONFIG_DIR, 'config.json');
  if (existsSync(configPath)) {
    try {
      const cfg = JSON.parse(readFileSync(configPath, 'utf8'));
      if (cfg.figma_token) return cfg.figma_token;
    } catch { /* cai no erro abaixo */ }
  }

  throw new Error(
    'FIGMA_TOKEN nao encontrado. Rode /stark-export:setup para configurar ' +
    `(grava em ${configPath}). Gere o token em: Figma > Settings > Security > Personal access tokens.`
  );
}

export function getCredentialsPath(override?: string): string {
  const candidate = override || cleanEnv(process.env.GOOGLE_CREDENTIALS_PATH)
    || join(CONFIG_DIR, 'credentials.json');

  if (existsSync(candidate)) return candidate;

  // Auto-corrige dupla extensão: credentials.json.json → credentials.json
  if (candidate.endsWith('.json.json')) {
    const fixed = candidate.slice(0, -5);
    if (existsSync(fixed)) return fixed;
  }

  throw new Error(
    `Arquivo de credenciais Google nao encontrado: ${candidate}. ` +
    'Rode /stark-export:setup para copiar o credentials.json para o lugar certo.'
  );
}

/**
 * Remove colchetes decorativos que o time usa no nome do frame.
 * O padrao documentado e "[DATA] - [NOME]" — com os colchetes literais — entao
 * "[17-08-2026]" e "[Dr Rodrigo Gomide]" sao entrada valida, nao erro de digitacao.
 */
export function stripBrackets(input: string): string {
  return input.trim().replace(/^\[\s*/, '').replace(/\s*\]$/, '').trim();
}

/**
 * Normaliza formatos de data do nome do frame para YYYY-MM-DD.
 *   DD-MM        ex: "27-05"        → "2026-05-27"  (ano corrente)
 *   DD-MM-AA     ex: "27-05-26"     → "2026-05-27"
 *   DD-MM-AAAA   ex: "17-08-2026"   → "2026-08-17"
 *   YYYY-MM-DD   ex: "2026-05-27"   → "2026-05-27"
 * Aceita com ou sem colchetes: "[17-08-2026]" e o mesmo que "17-08-2026".
 */
export function normalizeDate(input: string): string {
  const trimmed = stripBrackets(input);

  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;

  // DD-MM-AAAA — precisa vir ANTES de DD-MM-AA, senao "17-08-2026" nunca casa
  if (/^\d{2}-\d{2}-\d{4}$/.test(trimmed)) {
    const [day, month, year] = trimmed.split('-');
    return `${year}-${month}-${day}`;
  }

  if (/^\d{2}-\d{2}-\d{2}$/.test(trimmed)) {
    const [day, month, yy] = trimmed.split('-');
    return `20${yy}-${month}-${day}`;
  }

  if (/^\d{2}-\d{2}$/.test(trimmed)) {
    const [day, month] = trimmed.split('-');
    const year = new Date().getFullYear();
    return `${year}-${month}-${day}`;
  }

  throw new Error(
    `Formato de data nao reconhecido: "${input}". ` +
    'Use DD-MM, DD-MM-AA, DD-MM-AAAA ou YYYY-MM-DD. ' +
    'Ex: "27-05", "27-05-26", "17-08-2026", "2026-05-27".'
  );
}

export const MESES: Record<number, string> = {
  1: 'Janeiro', 2: 'Fevereiro', 3: 'Março', 4: 'Abril',
  5: 'Maio', 6: 'Junho', 7: 'Julho', 8: 'Agosto',
  9: 'Setembro', 10: 'Outubro', 11: 'Novembro', 12: 'Dezembro',
};

/**
 * Padrão das pastas de mês no Drive: "07. Julho" (Title Case).
 * A estrutura nova (piloto Dra. Amandia) usa Title Case — "04. Abril", "05. Maio".
 * A busca continua por `contains` case-insensitive, então meses legados em
 * UPPERCASE ("06. JUNHO") ainda são encontrados; só a criação segue o padrão novo.
 */
export function monthFolderName(mesNum: number): string {
  const nome = MESES[mesNum];
  if (!nome) throw new Error(`Mes invalido '${mesNum}'.`);
  return `${String(mesNum).padStart(2, '0')}. ${nome}`;
}

/**
 * Dias da semana em pt-BR (índice getUTCDay: 0=domingo … 6=sábado),
 * capitalizados e sem o sufixo "-feira" — padrão das pastas de data da estrutura nova.
 */
export const DIAS_SEMANA: Record<number, string> = {
  0: 'Domingo',
  1: 'Segunda',
  2: 'Terça',
  3: 'Quarta',
  4: 'Quinta',
  5: 'Sexta',
  6: 'Sábado',
};

/**
 * Monta o nome da pasta de data no padrão novo "DD.MM (Dia) - FORMATO".
 * Ex.: ("2025-04-08", "Carrossel") → "08.04 (Terça) - Carrossel".
 * Sem sufixo → "08.04 (Terça)". Usa getUTCDay para não deslocar o dia por fuso.
 *
 * @param normalized data já normalizada em YYYY-MM-DD (use normalizeDate antes)
 * @param folderSuffix tipo do post (ex.: "Carrossel", "Reels")
 */
export function formatDateFolder(normalized: string, folderSuffix?: string): string {
  const [, mm, dd] = normalized.split('-');
  // UTC para evitar deslocamento de fuso ao derivar o dia da semana
  const dow = new Date(`${normalized}T00:00:00Z`).getUTCDay();
  const dia = DIAS_SEMANA[dow];
  const base = `${dd}.${mm} (${dia})`;
  return folderSuffix ? `${base} - ${folderSuffix}` : base;
}

export const CONTENT_FOLDER_NAMES = [
  'Cronograma de Conteúdo',
  'C. Conteúdo',
  'Cronograma de Conteudo',
  'C. Conteudo',
];

// --- Estrutura nova (migração por ondas) ---
// Dentro do Shared Drive "Clientes", o folder do cliente (novo, COM ponto no "Dra.")
// ganha a subpasta "05 - Criativos — <Cliente>" (travessão longo). O conteúdo de
// feed orgânico fica em:
//   <Cliente> / 05 - Criativos — <Cliente> / Conteúdo Feed / <ANO> / NN. Mês / DD.MM (Dia) - FORMATO
// Confirmado empiricamente na piloto (Dra. Amandia Marchetti). "05 - Criativos" é
// SUBPASTA do cliente — não é pasta de topo em "Clientes".
export const CRIATIVOS_PREFIX = '05 - Criativos';

export const FEED_FOLDER_NAMES = [
  'Conteúdo Feed',
  'Conteudo Feed',
];

export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive';
