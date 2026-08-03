import { statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { getAccessToken } from './google-auth.js';
import {
  DRIVE_API_BASE,
  DRIVE_UPLOAD_BASE,
  MESES,
  monthFolderName,
  CONTENT_FOLDER_NAMES,
  normalizeDate,
  formatDateFolder,
  CRIATIVOS_PREFIX,
  FEED_FOLDER_NAMES,
} from '../utils/constants.js';

export interface UploadedFile {
  name: string;
  id: string;
  link: string;
  action: 'uploaded' | 'updated' | 'skipped';
}

export interface UploadResult {
  folderId: string;
  folderLink: string;
  created: boolean;
  files: UploadedFile[];
  steps: string[];
}

interface DriveFolder {
  id: string;
  name: string;
  webViewLink?: string;
}

async function driveGet(token: string, path: string, params: Record<string, string>): Promise<any> {
  const url = new URL(`${DRIVE_API_BASE}${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const resp = await fetch(url.toString(), {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!resp.ok) {
    throw new Error(`Drive API ${path} retornou ${resp.status}: ${await resp.text()}`);
  }
  return resp.json();
}

async function findSharedDrive(token: string, name: string): Promise<{ id: string; name: string } | null> {
  const data = await driveGet(token, '/drives', { pageSize: '50' });
  const drives: Array<{ id: string; name: string }> = data.drives || [];
  const match = drives.find((d) => d.name?.trim().toLowerCase() === name.trim().toLowerCase());
  return match || null;
}

async function listFolders(
  token: string,
  q: string,
  pageSize: number,
  driveId?: string,
): Promise<DriveFolder[]> {
  const params: Record<string, string> = {
    q,
    fields: 'files(id, name, webViewLink)',
    pageSize: String(pageSize),
    supportsAllDrives: 'true',
    includeItemsFromAllDrives: 'true',
  };
  if (driveId) {
    params.driveId = driveId;
    params.corpora = 'drive';
  }
  const data = await driveGet(token, '/files', params);
  return (data.files || []).map((f: any) => ({
    id: f.id,
    name: f.name,
    webViewLink: f.webViewLink || undefined,
  }));
}

function folderQuery(parentId: string): string {
  return `mimeType = 'application/vnd.google-apps.folder' and trashed = false and '${parentId}' in parents`;
}

async function findFolder(token: string, name: string, parentId: string, driveId?: string): Promise<DriveFolder | null> {
  const safeName = name.replace(/'/g, "\\'");
  const folders = await listFolders(token, `name = '${safeName}' and ${folderQuery(parentId)}`, 5, driveId);
  return folders[0] || null;
}

async function findFolderContains(token: string, searchText: string, parentId: string, driveId?: string): Promise<DriveFolder | null> {
  const safeText = searchText.replace(/'/g, "\\'");
  const folders = await listFolders(token, `name contains '${safeText}' and ${folderQuery(parentId)}`, 10, driveId);
  return folders[0] || null;
}

async function findContentFolder(token: string, parentId: string, driveId?: string): Promise<DriveFolder | null> {
  for (const name of CONTENT_FOLDER_NAMES) {
    const folder = await findFolder(token, name, parentId, driveId);
    if (folder) return folder;
  }
  for (const name of CONTENT_FOLDER_NAMES) {
    const folder = await findFolderContains(token, name, parentId, driveId);
    if (folder) return folder;
  }
  return null;
}

/**
 * Normaliza um nome para matching tolerante: minúsculas, sem acentos,
 * pontuação vira espaço, espaços colapsados.
 */
function normalizeName(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** Tokens significativos de um nome (ignora "dr"/"dra" e partículas curtas). */
function significantTokens(name: string): string[] {
  return normalizeName(name)
    .split(' ')
    .filter((t) => t.length >= 3 && t !== 'dra' && t !== 'dro' && t !== 'dr');
}

/** Lista todas as pastas dentro de parentId cujo nome contém `searchText` (não só a 1ª). */
async function findFoldersContains(
  token: string,
  searchText: string,
  parentId: string,
  driveId?: string,
): Promise<DriveFolder[]> {
  const safeText = searchText.replace(/'/g, "\\'");
  return listFolders(token, `name contains '${safeText}' and ${folderQuery(parentId)}`, 50, driveId);
}

/**
 * Estrutura nova (migração por ondas): dentro de "Clientes", encontra o folder do
 * cliente que já contém a subpasta "05 - Criativos — <Cliente>" e retorna essa
 * subpasta (a "Conteúdo Feed" fica dentro dela). Durante a migração convivem dois
 * folders de cliente — o antigo (sem ponto) e o novo (com ponto) — por isso
 * escolhemos o candidato que efetivamente tem a subpasta de Criativos. Retorna null
 * se o cliente ainda não foi migrado (mantém a estrutura antiga como fallback).
 */
async function findCriativosFolder(
  token: string,
  clientesId: string,
  clientName: string,
  driveId?: string,
): Promise<DriveFolder | null> {
  const tokens = significantTokens(clientName);
  if (tokens.length === 0) return null;

  // Busca candidatos de folder de cliente pelo token mais distintivo (o mais longo).
  const anchor = tokens.reduce((a, b) => (b.length > a.length ? b : a));
  const candidates = await findFoldersContains(token, anchor, clientesId, driveId);
  if (candidates.length === 0) return null;

  // Ordena por quantos tokens do nome do cliente casam (melhor match primeiro).
  candidates.sort((a, b) => {
    const sa = tokens.filter((t) => normalizeName(a.name).includes(t)).length;
    const sb = tokens.filter((t) => normalizeName(b.name).includes(t)).length;
    return sb - sa;
  });

  // Retorna a subpasta "05 - Criativos" do primeiro candidato que a tiver.
  for (const cand of candidates) {
    const score = tokens.filter((t) => normalizeName(cand.name).includes(t)).length;
    if (score === 0) continue;
    const criativos = await findFolderContains(token, CRIATIVOS_PREFIX, cand.id, driveId);
    if (criativos) return criativos;
  }
  return null;
}

/**
 * Acha a pasta do ANO. Nem todo cliente usa o ano puro ("2026"): alguns têm
 * "2026 AGENDAS" e "2026 CRIATIVOS" lado a lado, sem nenhuma "2026". Com mais de um
 * candidato NÃO escolhemos por conta própria — o chamador precisa passar startFolderId
 * (ou fixar drive_pasta_ano_id no clientes.yaml). Subir a agenda na pasta errada do
 * cliente é pior que falhar. Retorna null quando não existe candidato (aí o chamador cria).
 */
async function resolveYearFolder(
  token: string,
  parentId: string,
  ano: string,
  driveId?: string,
): Promise<DriveFolder | null> {
  const exact = await findFolder(token, ano, parentId, driveId);
  if (exact) return exact;

  const candidates = await findFoldersContains(token, ano, parentId, driveId);
  if (candidates.length === 1) return candidates[0];
  if (candidates.length > 1) {
    const lista = candidates.map((c) => `"${c.name}" (${c.id})`).join(', ');
    throw new Error(
      `Mais de uma pasta candidata para o ano ${ano}: ${lista}. ` +
      'Passe startFolderId com o ID da pasta correta (ou fixe drive_pasta_ano_id ' +
      'no clientes.yaml) para nao subir no lugar errado.'
    );
  }
  return null;
}

async function createFolder(token: string, name: string, parentId: string): Promise<DriveFolder> {
  const url = `${DRIVE_API_BASE}/files?supportsAllDrives=true&fields=id,name,webViewLink`;
  const resp = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json; charset=UTF-8',
    },
    body: JSON.stringify({
      name,
      mimeType: 'application/vnd.google-apps.folder',
      parents: [parentId],
    }),
  });
  if (!resp.ok) {
    throw new Error(`Erro ao criar pasta '${name}' (${resp.status}): ${await resp.text()}`);
  }
  const data = await resp.json() as any;
  return { id: data.id, name: data.name, webViewLink: data.webViewLink || undefined };
}

/**
 * Busca a pasta do mês priorizando o padrão oficial "MM. MÊS" (ex: "06. JUNHO").
 * Evita cair em duplicatas fora do padrão (ex: "Junho").
 */
async function findOrCreateMonthFolder(
  token: string,
  mesNum: number,
  parentId: string,
  driveId: string | undefined,
  steps: string[],
): Promise<DriveFolder> {
  const padrao = monthFolderName(mesNum); // "06. JUNHO"
  const nome = MESES[mesNum];             // "Junho"

  let pasta = await findFolder(token, padrao, parentId, driveId);
  if (!pasta) {
    // contains casa "06. JUNHO", "junho", "Junho" — Drive é case-insensitive
    pasta = await findFolderContains(token, nome, parentId, driveId);
  }
  if (!pasta) {
    pasta = await createFolder(token, padrao, parentId);
    steps.push(`[mes] ${padrao} — criado -> ${pasta.id}`);
  } else {
    steps.push(`[mes] ${pasta.name} -> ${pasta.id}`);
  }
  return pasta;
}

async function findFileInFolder(
  token: string,
  name: string,
  parentId: string,
): Promise<{ id: string; size: number; webViewLink?: string } | null> {
  const safeName = name.replace(/'/g, "\\'");
  const data = await driveGet(token, '/files', {
    q: `name = '${safeName}' and '${parentId}' in parents and trashed = false and mimeType != 'application/vnd.google-apps.folder'`,
    fields: 'files(id, name, size, webViewLink)',
    pageSize: '2',
    supportsAllDrives: 'true',
    includeItemsFromAllDrives: 'true',
  });
  const f = (data.files || [])[0];
  return f ? { id: f.id, size: Number(f.size || 0), webViewLink: f.webViewLink } : null;
}

async function uploadFile(token: string, filePath: string, parentId: string): Promise<UploadedFile> {
  const fileName = basename(filePath);
  const ext = fileName.toLowerCase().split('.').pop();
  const mimeType =
    ext === 'png' ? 'image/png' :
    ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' :
    ext === 'mp4' ? 'video/mp4' :
    ext === 'mov' ? 'video/quicktime' :
    'application/octet-stream';

  const size = statSync(filePath).size;

  // Idempotência: arquivo já no Drive com mesmo nome e tamanho → não sobe de novo;
  // mesmo nome e tamanho diferente → atualiza o conteúdo (sem criar duplicata)
  const existing = await findFileInFolder(token, fileName, parentId);
  if (existing && existing.size === size) {
    return {
      name: fileName,
      id: existing.id,
      link: existing.webViewLink || `https://drive.google.com/file/d/${existing.id}/view`,
      action: 'skipped',
    };
  }

  const initUrl = existing
    ? `${DRIVE_UPLOAD_BASE}/files/${existing.id}?uploadType=resumable&supportsAllDrives=true&fields=id,name,webViewLink`
    : `${DRIVE_UPLOAD_BASE}/files?uploadType=resumable&supportsAllDrives=true&fields=id,name,webViewLink`;

  // Upload resumable em 2 passos — suporta arquivos grandes (vídeos de Reels)
  const initResp = await fetch(initUrl, {
    method: existing ? 'PATCH' : 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Type': mimeType,
      'X-Upload-Content-Length': String(size),
    },
    body: JSON.stringify(existing ? { name: fileName } : { name: fileName, parents: [parentId] }),
  });
  if (!initResp.ok) {
    throw new Error(`Erro ao iniciar upload de ${fileName} (${initResp.status}): ${await initResp.text()}`);
  }
  const location = initResp.headers.get('location');
  if (!location) throw new Error(`Upload de ${fileName}: sessao resumable sem Location.`);

  const body = await readFile(filePath);
  const upResp = await fetch(location, {
    method: 'PUT',
    headers: { 'Content-Type': mimeType, 'Content-Length': String(size) },
    body,
  });
  if (!upResp.ok) {
    throw new Error(`Erro no upload de ${fileName} (${upResp.status}): ${await upResp.text()}`);
  }
  const data = await upResp.json() as any;
  return {
    name: data.name,
    id: data.id,
    link: data.webViewLink || `https://drive.google.com/file/d/${data.id}/view`,
    action: existing ? 'updated' : 'uploaded',
  };
}

interface NavigationResult {
  folderId: string;
  folderLink: string;
  created: boolean;
  steps: string[];
}

/**
 * Dentro de uma pasta de ANO, garante "NN. Mês" e depois "DD.MM (Dia) - FORMATO".
 * Reaproveitado pelos três caminhos (override, estrutura nova e fallback antigo).
 */
async function ensureMonthDateFolder(
  token: string,
  anoId: string,
  mesNum: number,
  dateFolderName: string,
  driveId: string | undefined,
  steps: string[],
): Promise<{ folderId: string; folderLink: string; created: boolean }> {
  const pastaMes = await findOrCreateMonthFolder(token, mesNum, anoId, driveId, steps);

  let pastaData = await findFolder(token, dateFolderName, pastaMes.id, driveId);
  let created = false;
  if (!pastaData) {
    pastaData = await createFolder(token, dateFolderName, pastaMes.id);
    created = true;
    steps.push(`[data] ${dateFolderName} — criado -> ${pastaData.id}`);
  } else {
    steps.push(`[data] ${dateFolderName} -> ${pastaData.id}`);
  }

  const folderLink = pastaData.webViewLink || `https://drive.google.com/drive/folders/${pastaData.id}`;
  return { folderId: pastaData.id, folderLink, created };
}

async function navigateToDateFolder(
  token: string,
  clientName: string,
  dateStr: string,
  startFolderId?: string,
  folderSuffix?: string,
): Promise<NavigationResult> {
  const normalized = normalizeDate(dateStr);
  const parts = normalized.split('-');
  dateStr = normalized;

  const ano = parts[0];
  const mesNum = parseInt(parts[1], 10);
  if (!MESES[mesNum]) throw new Error(`Mes invalido '${parts[1]}'.`);

  const dateFolderName = formatDateFolder(dateStr, folderSuffix);
  const steps: string[] = [];

  // Modo override: startFolderId aponta direto para a pasta de ano do cliente
  // (na estrutura nova: ".../Conteúdo Feed/<ANO>"). Navega só mês → data.
  if (startFolderId) {
    steps.push(`[override] startFolderId -> ${startFolderId} (${clientName})`);
    const nav = await ensureMonthDateFolder(token, startFolderId, mesNum, dateFolderName, undefined, steps);
    return { ...nav, steps };
  }

  // Modo padrão: descobre o Drive "Clientes" e decide entre estrutura NOVA e ANTIGA.
  let driveId: string | undefined;

  const sharedDrive = await findSharedDrive(token, 'Clientes');
  let clientesId: string;

  if (sharedDrive) {
    clientesId = sharedDrive.id;
    driveId = sharedDrive.id;
    steps.push(`[1] Clientes (Shared Drive) -> ${clientesId}`);
  } else {
    const folders = await listFolders(
      token,
      "name = 'Clientes' and mimeType = 'application/vnd.google-apps.folder' and trashed = false",
      5,
    );
    if (folders.length === 0) {
      throw new Error("Pasta/Drive 'Clientes' nao encontrado. Verifique se foi compartilhado com o service account.");
    }
    clientesId = folders[0].id;
    steps.push(`[1] Clientes (pasta) -> ${clientesId}`);
  }

  // --- Estrutura NOVA (auto-detecção) ---
  // <Cliente> → "05 - Criativos — <Cliente>" → "Conteúdo Feed" → ano → mês → data.
  const criativos = await findCriativosFolder(token, clientesId, clientName, driveId);
  if (criativos) {
    steps.push(`[novo] ${criativos.name} -> ${criativos.id}`);

    let feed = await findFolder(token, FEED_FOLDER_NAMES[0], criativos.id, driveId);
    for (const alt of FEED_FOLDER_NAMES.slice(1)) {
      if (!feed) feed = await findFolderContains(token, alt, criativos.id, driveId);
    }
    if (!feed) {
      feed = await createFolder(token, FEED_FOLDER_NAMES[0], criativos.id);
      steps.push(`[feed] ${FEED_FOLDER_NAMES[0]} — criado -> ${feed.id}`);
    } else {
      steps.push(`[feed] ${feed.name} -> ${feed.id}`);
    }

    let pastaAno = await resolveYearFolder(token, feed.id, ano, driveId);
    if (!pastaAno) {
      pastaAno = await createFolder(token, ano, feed.id);
      steps.push(`[ano] ${ano} — criado -> ${pastaAno.id}`);
    } else {
      steps.push(`[ano] ${pastaAno.name} -> ${pastaAno.id}`);
    }

    const nav = await ensureMonthDateFolder(token, pastaAno.id, mesNum, dateFolderName, driveId, steps);
    return { ...nav, steps };
  }

  // --- Estrutura ANTIGA (fallback: cliente não migrado) ---
  // Clientes → cliente → Cronograma de Conteúdo → [Artes] → ano → mês → data.
  let cliente = await findFolder(token, clientName, clientesId, driveId);
  if (!cliente) cliente = await findFolderContains(token, clientName, clientesId, driveId);
  if (!cliente) {
    throw new Error(`Pasta do cliente '${clientName}' nao encontrada dentro de 'Clientes'.`);
  }
  steps.push(`[2] ${cliente.name} -> ${cliente.id}`);

  const conteudo = await findContentFolder(token, cliente.id, driveId);
  if (!conteudo) {
    throw new Error(
      `Pasta de conteudo nao encontrada em '${cliente.name}'. ` +
      `Estrutura nova: '${CRIATIVOS_PREFIX}' / '${FEED_FOLDER_NAMES[0]}'. ` +
      `Estrutura legada: ${CONTENT_FOLDER_NAMES.join(' / ')}.`
    );
  }
  steps.push(`[3] ${conteudo.name} -> ${conteudo.id}`);

  let pastaAno = await findFolder(token, ano, conteudo.id, driveId);
  if (pastaAno) {
    steps.push(`[artes] pulado (ano encontrado direto no Conteudo)`);
    steps.push(`[ano] ${ano} -> ${pastaAno.id}`);
  } else {
    let artes = await findFolder(token, 'Artes', conteudo.id, driveId);
    if (!artes) artes = await findFolderContains(token, 'Artes', conteudo.id, driveId);
    if (!artes) {
      artes = await createFolder(token, 'Artes', conteudo.id);
      steps.push(`[artes] Artes — criado -> ${artes.id}`);
    } else {
      steps.push(`[artes] ${artes.name} -> ${artes.id}`);
    }

    pastaAno = await findFolder(token, ano, artes.id, driveId);
    if (!pastaAno) {
      pastaAno = await createFolder(token, ano, artes.id);
      steps.push(`[ano] ${ano} — criado -> ${pastaAno.id}`);
    } else {
      steps.push(`[ano] ${ano} -> ${pastaAno.id}`);
    }
  }

  const nav = await ensureMonthDateFolder(token, pastaAno.id, mesNum, dateFolderName, driveId, steps);
  return { ...nav, steps };
}

export async function uploadToDrive(params: {
  clientName: string;
  date: string;
  files?: string[];
  dryRun?: boolean;
  credentialsPath?: string;
  startFolderId?: string;
  folderSuffix?: string;
}): Promise<UploadResult> {
  const { clientName, date, files = [], dryRun = false, credentialsPath, startFolderId, folderSuffix } = params;

  const token = await getAccessToken(credentialsPath);
  const nav = await navigateToDateFolder(token, clientName, date, startFolderId, folderSuffix);

  if (dryRun) {
    return { folderId: nav.folderId, folderLink: nav.folderLink, created: nav.created, files: [], steps: nav.steps };
  }

  const validFiles = files.filter((f) => {
    try { statSync(f); return true; } catch { return false; }
  });

  if (validFiles.length === 0) {
    throw new Error('Nenhum arquivo valido encontrado para upload. Use dryRun para testar navegacao.');
  }

  const uploaded: UploadedFile[] = [];
  for (const filePath of validFiles) {
    uploaded.push(await uploadFile(token, filePath, nav.folderId));
  }

  return {
    folderId: nav.folderId,
    folderLink: nav.folderLink,
    created: nav.created,
    files: uploaded,
    steps: nav.steps,
  };
}
