// IDEA 사업단 관리자 페이지 — GitHub Contents API를 통해 data/news.json, data/instagram.json,
// data/gallery.json 과 업로드 파일(assets/)을 직접 커밋합니다. 토큰은 이 브라우저의 localStorage에만 저장되며 외부로 전송되지 않습니다.

const REPO_OWNER = 'ideamyongji';
const REPO_NAME = 'ideamyongji.github.io';
const BRANCH = 'main';
const API_BASE = `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}`;
const TOKEN_KEY = 'idea_admin_gh_token';
const UNLOCK_KEY = 'idea_admin_unlocked';

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];

function utf8ToB64(str) { return btoa(unescape(encodeURIComponent(str))); }
function b64ToUtf8(b64) { return decodeURIComponent(escape(atob(b64))); }
function getToken() { return localStorage.getItem(TOKEN_KEY) || ''; }

async function sha256Hex(text) {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// data/admin-config.json은 공개 파일이므로 토큰 없이 일반 fetch로 읽습니다.
async function fetchAdminConfigPublic() {
  try {
    const res = await fetch('data/admin-config.json', { cache: 'no-store' });
    if (!res.ok) return { passwordHash: null };
    return await res.json();
  } catch (e) {
    return { passwordHash: null };
  }
}

function showStatus(el, message, type) {
  el.textContent = message;
  el.className = `status-msg show ${type}`;
}
function hideStatus(el) { el.className = 'status-msg'; }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function gh(path, options = {}) {
  const token = getToken();
  if (!token) throw new Error('먼저 GitHub 토큰을 입력하고 저장하세요.');
  const method = (options.method || 'GET').toUpperCase();
  const res = await fetch(API_BASE + path, {
    // GitHub API의 GET 응답은 Cache-Control: max-age=60 이라 브라우저가 1분 동안 캐시합니다.
    // 그러면 방금 커밋한 내용 대신 예전 gallery.json·브랜치 위치를 읽어 저장 시 409/422 충돌이 나므로 항상 새로 받습니다.
    cache: method === 'GET' ? 'no-store' : 'default',
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      ...(options.headers || {}),
    },
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    let msg = res.statusText;
    try { const j = await res.json(); msg = j.message || msg; } catch (e) { /* ignore */ }
    const err = new Error(`GitHub API 오류 (${res.status}): ${msg}`);
    err.status = res.status;
    throw err;
  }
  if (res.status === 204) return null;
  return res.json();
}

async function getJSONFile(path) {
  const data = await gh(`/contents/${path}?ref=${BRANCH}`);
  if (!data) return { sha: null, content: [] };
  return { sha: data.sha, content: JSON.parse(b64ToUtf8(data.content)) };
}

async function putJSONFile(path, content, sha, message) {
  const body = { message, branch: BRANCH, content: utf8ToB64(JSON.stringify(content, null, 2) + '\n') };
  if (sha) body.sha = sha;
  return gh(`/contents/${path}`, { method: 'PUT', body: JSON.stringify(body) });
}

// JSON 파일을 최신 상태로 읽어 mutate(content)로 고친 뒤 저장합니다. 그 사이 다른 커밋이 끼어들어
// 충돌(409/422)이 나면 다시 읽어서 같은 수정을 재적용합니다(최대 3회).
async function mutateJSONFile(path, mutate, message) {
  for (let attempt = 1; ; attempt++) {
    const { sha, content } = await getJSONFile(path);
    const result = mutate(content);
    try {
      await putJSONFile(path, content, sha, typeof message === 'function' ? message(result) : message);
      return result;
    } catch (e) {
      if (![409, 422].includes(e.status) || attempt >= 3) throw e;
      await sleep(1000 * attempt);
    }
  }
}

// 큰 파일 업로드: GitHub Contents API(PUT /contents)는 1MB 제한이 있어,
// Git Data API(blob → tree → commit → ref 갱신)를 직접 조합해 최대 100MB까지 업로드합니다.
async function uploadLargeFile(path, base64Content, message) {
  const blob = await gh('/git/blobs', {
    method: 'POST',
    body: JSON.stringify({ content: base64Content, encoding: 'base64' }),
  });

  // 브랜치가 그 사이 다른 커밋으로 움직였으면 ref 갱신이 422(not a fast forward)로 거절됩니다.
  // 그때는 최신 커밋을 다시 읽어 그 위에 커밋을 새로 만들어 재시도합니다(최대 3회, 강제 덮어쓰기 없음).
  for (let attempt = 1; ; attempt++) {
    const ref = await gh(`/git/refs/heads/${BRANCH}`);
    const baseCommitSha = ref.object.sha;
    const baseCommit = await gh(`/git/commits/${baseCommitSha}`);

    const tree = await gh('/git/trees', {
      method: 'POST',
      body: JSON.stringify({
        base_tree: baseCommit.tree.sha,
        tree: [{ path, mode: '100644', type: 'blob', sha: blob.sha }],
      }),
    });

    const commit = await gh('/git/commits', {
      method: 'POST',
      body: JSON.stringify({ message, tree: tree.sha, parents: [baseCommitSha] }),
    });

    try {
      await gh(`/git/refs/heads/${BRANCH}`, {
        method: 'PATCH',
        body: JSON.stringify({ sha: commit.sha }),
      });
      return;
    } catch (e) {
      if (e.status !== 422 || attempt >= 3) throw e;
      await sleep(1000 * attempt);
    }
  }
}

async function deleteFile(path, sha, message) {
  return gh(`/contents/${path}`, { method: 'DELETE', body: JSON.stringify({ message, sha, branch: BRANCH }) });
}

function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1]);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

function sanitizeFileName(name) {
  return name.replace(/\s+/g, '_').replace(/[^\w.\-가-힣]/g, '');
}

const MAX_UPLOAD_BYTES = 100 * 1024 * 1024; // GitHub Git Data API(blob)의 실질 상한

// 사진을 원본 그대로 올리면(휴대폰 사진은 보통 2~4MB, 4000px 이상) 방문자가
// 화면에서 350px로 보이는 사진 때문에 수 MB를 내려받게 됩니다.
// 업로드 직전에 브라우저에서 긴 변 1600px로 줄이고 JPEG로 다시 인코딩합니다.
const IMAGE_MAX_EDGE = 1600;
const IMAGE_QUALITY = 0.82;
const RESIZABLE_TYPE_RE = /^image\/(jpeg|png|webp)$/i;

function loadImageBitmap(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('이미지를 열 수 없습니다')); };
    img.src = url;
  });
}

// 반환: { blob, ext, width, height } — 줄일 필요가 없으면 blob은 null
async function shrinkImage(file) {
  if (!RESIZABLE_TYPE_RE.test(file.type)) return null;
  let img;
  try { img = await loadImageBitmap(file); } catch (_) { return null; }

  const scale = Math.min(1, IMAGE_MAX_EDGE / Math.max(img.naturalWidth, img.naturalHeight));
  const w = Math.round(img.naturalWidth * scale);
  const h = Math.round(img.naturalHeight * scale);

  // 이미 작고 용량도 넉넉하면 원본을 그대로 씁니다(불필요한 재인코딩 방지)
  if (scale === 1 && file.size <= 400 * 1024 && /jpeg/i.test(file.type)) {
    return { blob: null, ext: 'jpg', width: w, height: h };
  }

  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.fillStyle = '#fff';           // PNG 투명 배경이 검게 나오지 않도록
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(img, 0, 0, w, h);

  const blob = await new Promise((res) => canvas.toBlob(res, 'image/jpeg', IMAGE_QUALITY));
  if (!blob) return { blob: null, ext: 'jpg', width: w, height: h };
  return { blob, ext: 'jpg', width: w, height: h };
}

function readBlobAsBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1]);
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

async function uploadFileAndGetPath(file, folder, message) {
  const shrunk = await shrinkImage(file);
  let safeName = sanitizeFileName(file.name);
  let payload = file;

  if (shrunk) {
    // 파일명 끝에 실제 픽셀 치수를 남깁니다. 리뉴얼 사이트(site/src/newsData.ts의 sizeOf)가 이걸 읽어 <img>에
    // width/height를 채우고, 사진 로드 중 레이아웃이 튀는 현상을 막습니다.
    const stem = safeName.replace(/\.[^.]+$/, '');
    safeName = `${stem}_${shrunk.width}x${shrunk.height}.${shrunk.ext}`;
    if (shrunk.blob) payload = shrunk.blob;
  }

  const path = `${folder}/${Date.now()}_${safeName}`;
  const base64 = shrunk && shrunk.blob ? await readBlobAsBase64(shrunk.blob) : await readFileAsBase64(payload);
  await uploadLargeFile(path, base64, message);
  return path;
}

// ---------- 공지사항 ----------

// "YYYY.MM.DD" 형식의 날짜 문자열을 비교 가능한 숫자로 변환 (0 패딩 여부와 무관하게 정확히 비교)
function dateSortValue(dateStr) {
  const [y = 0, m = 0, d = 0] = String(dateStr || '').split('.').map(Number);
  return y * 10000 + m * 100 + d;
}

async function renderNoticeList() {
  const listEl = $('#notice-admin-list');
  listEl.innerHTML = '<p style="color:var(--ink-500);">불러오는 중…</p>';
  try {
    const { content } = await getJSONFile('data/news.json');
    if (!content.length) {
      listEl.innerHTML = '<p style="color:var(--ink-500);">등록된 공지사항이 없습니다.</p>';
      return;
    }
    // 화면에는 최신 날짜순으로 보여주되, 수정·삭제 버튼은 실제 저장된 배열의
    // 원래 인덱스(i)를 그대로 참조해 정렬 순서와 무관하게 올바른 항목을 가리키게 합니다.
    const sorted = content
      .map((item, i) => ({ item, i }))
      .sort((a, b) => dateSortValue(b.item.date) - dateSortValue(a.item.date));
    listEl.innerHTML = sorted.map(({ item, i }) => `
      <div class="admin-row">
        <div>
          <div class="title">[${item.category}] ${item.title}</div>
          <div class="meta">${item.date}${item.content ? ' · 내용 있음' : ' · 내용 없음(제목만 표시)'}${item.attachment ? ' · 파일 첨부됨' : ''}</div>
        </div>
        <div style="display:flex; gap:8px; flex-shrink:0;">
          <button class="btn btn--outline btn--sm" data-edit-notice="${i}">수정</button>
          <button class="btn btn--danger btn--sm" data-delete-notice="${i}">삭제</button>
        </div>
      </div>
    `).join('');
  } catch (e) {
    listEl.innerHTML = `<p style="color:#d92d20;">${e.message}</p>`;
  }
}

async function addNotice(date, category, title, contentText, attachmentFile) {
  let attachmentPath = '';
  if (attachmentFile) {
    attachmentPath = await uploadFileAndGetPath(attachmentFile, 'assets/files/news', `공지사항 첨부파일 업로드: ${title}`);
  }
  const { sha, content } = await getJSONFile('data/news.json');
  content.unshift({ date, category, title, content: contentText || '', attachment: attachmentPath });
  await putJSONFile('data/news.json', content, sha, `공지사항 등록: ${title}`);
}

async function getNotice(index) {
  const { content } = await getJSONFile('data/news.json');
  return content[index];
}

async function updateNotice(index, date, category, title, contentText, attachmentFile, removeAttachment) {
  const { sha, content } = await getJSONFile('data/news.json');
  const existing = content[index] || {};
  let attachmentPath = existing.attachment || '';

  if (attachmentFile) {
    attachmentPath = await uploadFileAndGetPath(attachmentFile, 'assets/files/news', `공지사항 첨부파일 교체: ${title}`);
    if (existing.attachment) {
      try {
        const fileData = await gh(`/contents/${existing.attachment}?ref=${BRANCH}`);
        if (fileData) await deleteFile(existing.attachment, fileData.sha, `공지사항 기존 첨부파일 삭제: ${title}`);
      } catch (e) { /* 무시 */ }
    }
  } else if (removeAttachment && existing.attachment) {
    try {
      const fileData = await gh(`/contents/${existing.attachment}?ref=${BRANCH}`);
      if (fileData) await deleteFile(existing.attachment, fileData.sha, `공지사항 첨부파일 삭제: ${title}`);
    } catch (e) { /* 무시 */ }
    attachmentPath = '';
  }

  content[index] = { date, category, title, content: contentText || '', attachment: attachmentPath };
  await putJSONFile('data/news.json', content, sha, `공지사항 수정: ${title}`);
}

async function deleteNotice(index) {
  const { sha, content } = await getJSONFile('data/news.json');
  const removed = content.splice(index, 1)[0];
  await putJSONFile('data/news.json', content, sha, `공지사항 삭제: ${removed ? removed.title : ''}`);
  if (removed && removed.attachment) {
    try {
      const fileData = await gh(`/contents/${removed.attachment}?ref=${BRANCH}`);
      if (fileData) await deleteFile(removed.attachment, fileData.sha, `공지사항 첨부파일 삭제: ${removed.title}`);
    } catch (e) { /* 첨부파일 삭제 실패는 무시 (목록에서는 이미 제거됨) */ }
  }
}

// ---------- 인스타그램 ----------
// 게시물 링크만 저장하고, 사이트(news.html)가 인스타그램 공식 임베드로 그려 보여줍니다.

function escapeHtml(text) {
  return String(text ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

// 앱의 "링크 복사"로 받은 여러 형태를 https://www.instagram.com/{p|reel|tv}/{코드}/ 하나로 정리합니다.
//  예) https://www.instagram.com/idea.myongji/p/ABC123/?igsh=xxxx → https://www.instagram.com/p/ABC123/
//      https://instagram.com/reels/ABC123 → https://www.instagram.com/reel/ABC123/
function normalizeInstagramUrl(raw) {
  let u;
  try { u = new URL(String(raw).trim()); } catch (e) { return null; }
  if (!/^(www\.|m\.)?instagram\.com$/i.test(u.hostname)) return null;
  const m = u.pathname.match(/^\/(?:[A-Za-z0-9._]+\/)?(p|reel|reels|tv)\/([A-Za-z0-9_-]+)\/?$/);
  if (!m) return null;
  const kind = m[1] === 'reels' ? 'reel' : m[1];
  return `https://www.instagram.com/${kind}/${m[2]}/`;
}

async function renderInstagramList() {
  const listEl = $('#instagram-admin-list');
  listEl.innerHTML = '<p style="color:var(--ink-500);">불러오는 중…</p>';
  try {
    const { content } = await getJSONFile('data/instagram.json');
    if (!content.length) {
      listEl.innerHTML = '<p style="color:var(--ink-500);">등록된 게시물이 없습니다.</p>';
      return;
    }
    // 공지사항과 같이 최신 날짜순으로 보여주되 삭제 버튼은 저장된 배열의 원래 인덱스를 가리킵니다.
    const sorted = content
      .map((item, i) => ({ item, i }))
      .sort((a, b) => dateSortValue(b.item.date) - dateSortValue(a.item.date));
    listEl.innerHTML = sorted.map(({ item, i }) => `
      <div class="admin-row">
        <div style="min-width:0;">
          <div class="title">${escapeHtml(item.caption || '(메모 없음)')}</div>
          <div class="meta">${escapeHtml(item.date)} · <a href="${escapeHtml(item.url)}" target="_blank" rel="noopener" style="word-break:break-all;">${escapeHtml(item.url.replace('https://www.instagram.com', ''))}</a></div>
        </div>
        <button class="btn btn--danger btn--sm" data-delete-instagram="${i}">삭제</button>
      </div>
    `).join('');
  } catch (e) {
    listEl.innerHTML = `<p style="color:#d92d20;">${escapeHtml(e.message)}</p>`;
  }
}

async function addInstagramPost(date, url, caption) {
  const { sha, content } = await getJSONFile('data/instagram.json');
  if (content.some((item) => item.url === url)) throw new Error('이미 등록된 게시물입니다.');
  const entry = { date, url };
  if (caption) entry.caption = caption;
  content.unshift(entry);
  await putJSONFile('data/instagram.json', content, sha, `인스타그램 게시물 등록: ${caption || url}`);
}

async function deleteInstagramPost(index) {
  const { sha, content } = await getJSONFile('data/instagram.json');
  const removed = content.splice(index, 1)[0];
  await putJSONFile('data/instagram.json', content, sha, `인스타그램 게시물 삭제: ${removed ? (removed.caption || removed.url) : ''}`);
}

// ---------- 포토갤러리 ----------

async function renderGalleryList() {
  const listEl = $('#gallery-admin-list');
  listEl.innerHTML = '<p style="color:var(--ink-500);">불러오는 중…</p>';
  try {
    const { content } = await getJSONFile('data/gallery.json');
    if (!content.length) {
      listEl.innerHTML = '<p style="color:var(--ink-500);">등록된 사진이 없습니다.</p>';
      return;
    }
    listEl.innerHTML = content.map((item, i) => {
      const count = Array.isArray(item.images) ? item.images.length : (item.image ? 1 : 0);
      return `
      <div class="admin-row">
        <div>
          <div class="title">${item.caption || '(설명 없음)'}</div>
          <div class="meta">${item.date} · 사진 ${count}장</div>
        </div>
        <div style="display:flex; gap:8px; flex-shrink:0;">
          <button type="button" class="btn btn--outline btn--sm" data-edit-gallery="${i}">수정</button>
          <label class="btn btn--outline btn--sm" style="cursor:pointer; margin-bottom:0;">
            <span>사진 추가</span>
            <input type="file" accept="image/*" multiple data-add-gallery-input="${i}" style="display:none;">
          </label>
          <button class="btn btn--danger btn--sm" data-delete-gallery="${i}">삭제</button>
        </div>
      </div>
    `;
    }).join('');
  } catch (e) {
    listEl.innerHTML = `<p style="color:#d92d20;">${e.message}</p>`;
  }
}

// 여러 장을 순차 업로드합니다(GitHub Git Data API 커밋을 동시에 여러 번 하면
// 같은 브랜치 ref를 두고 경합이 생겨 일부 파일이 유실될 수 있어, 하나씩 완료 후 다음 진행).
async function addGalleryPhotos(date, caption, files, onProgress) {
  const images = [];
  for (const file of files) {
    const path = await uploadFileAndGetPath(file, 'assets/images/gallery', `포토갤러리 사진 업로드: ${caption || date}`);
    images.push(path);
    if (onProgress) onProgress(images.length, files.length);
  }
  await mutateJSONFile('data/gallery.json', (content) => {
    content.unshift({ date, caption: caption || '', images });
  }, `포토갤러리 등록: ${caption || date} (${images.length}장)`);
}

function galleryImagesOf(item) {
  if (!item) return [];
  return Array.isArray(item.images) ? [...item.images] : (item.image ? [item.image] : []);
}

async function getGalleryPost(index) {
  const { content } = await getJSONFile('data/gallery.json');
  return content[index];
}

// 날짜·설명을 수정합니다. snapshot은 수정 화면을 열 때 읽은 게시물, keep은 남길 기존 사진을
// 원하는 순서대로(첫 번째 = 대표 사진) 담은 배열입니다. 새로 고른 사진은 그 뒤에 이어 붙이고,
// keep에서 빠진 사진은 저장 후 저장소에서도 지웁니다.
async function updateGalleryPost(index, snapshot, keep, date, caption, files, onProgress) {
  const uploaded = [];
  if (files && files.length) {
    for (const file of files) {
      const path = await uploadFileAndGetPath(file, 'assets/images/gallery', `포토갤러리 사진 추가: ${caption || date}`);
      uploaded.push(path);
      if (onProgress) onProgress(uploaded.length, files.length);
    }
  }
  const before = galleryImagesOf(snapshot);
  const removed = before.filter((p) => !keep.includes(p));
  const saved = await mutateJSONFile('data/gallery.json', (content) => {
    const same = (g) => g && g.date === snapshot.date && (g.caption || '') === (snapshot.caption || '');
    const at = same(content[index]) ? index : content.findIndex(same);
    if (at < 0) throw new Error('게시물을 찾을 수 없습니다. 목록을 새로고침해 주세요.');
    const current = galleryImagesOf(content[at]);
    // 수정 화면을 연 뒤 다른 곳에서 추가된 사진은 잃지 않도록 뒤에 붙입니다.
    const extra = current.filter((p) => !before.includes(p));
    const images = [...keep.filter((p) => current.includes(p)), ...extra, ...uploaded];
    if (!images.length) throw new Error('사진을 최소 1장 남겨 주세요.');
    content[at] = { date, caption: caption || '', images };
    return images;
  }, `포토갤러리 수정: ${caption || date}${removed.length ? ` (사진 ${removed.length}장 삭제)` : ''}`);
  for (const image of removed.filter((p) => !saved.includes(p))) {
    try {
      const fileData = await gh(`/contents/${image}?ref=${BRANCH}`);
      if (fileData) await deleteFile(image, fileData.sha, `포토갤러리 사진 삭제: ${caption || date}`);
    } catch (e) { /* 파일 삭제 실패는 무시 (목록에서는 이미 제거됨) */ }
  }
}

// 이미 등록된 게시물에 사진을 추가로 업로드합니다. 파일 선택 창은 한 폴더 안에서만
// 여러 장을 고를 수 있는 OS 제약이 있어서, 서로 다른 폴더의 사진을 한 게시물로 모으려면
// 이 기능으로 여러 번 나눠 추가하면 됩니다.
async function appendGalleryPhotos(index, files, onProgress) {
  const { content: before } = await getJSONFile('data/gallery.json');
  const target = before[index];
  if (!target) throw new Error('게시물을 찾을 수 없습니다. 목록을 새로고침해 주세요.');
  const label = target.caption || target.date;

  const uploaded = [];
  for (const file of files) {
    const path = await uploadFileAndGetPath(file, 'assets/images/gallery', `포토갤러리 사진 추가: ${label}`);
    uploaded.push(path);
    if (onProgress) onProgress(uploaded.length, files.length);
  }

  await mutateJSONFile('data/gallery.json', (content) => {
    // 업로드하는 동안 목록 순서가 바뀌었을 수 있어, 같은 날짜·설명의 게시물을 다시 찾습니다.
    const same = (g) => g && g.date === target.date && (g.caption || '') === (target.caption || '');
    const at = same(content[index]) ? index : content.findIndex(same);
    const item = content[at];
    if (!item) throw new Error('업로드는 완료됐지만 게시물을 찾지 못해 목록에 반영하지 못했습니다. 목록을 새로고침해 주세요.');
    const existingImages = Array.isArray(item.images) ? item.images : (item.image ? [item.image] : []);
    item.images = [...existingImages, ...uploaded];
    delete item.image;
  }, `포토갤러리 사진 추가: ${label} (+${uploaded.length}장)`);
}

async function deleteGalleryPhoto(index) {
  const removed = await mutateJSONFile('data/gallery.json',
    (content) => content.splice(index, 1)[0],
    (r) => `포토갤러리 삭제: ${r ? (r.caption || r.date) : ''}`);
  const images = removed ? (Array.isArray(removed.images) ? removed.images : (removed.image ? [removed.image] : [])) : [];
  for (const image of images) {
    try {
      const fileData = await gh(`/contents/${image}?ref=${BRANCH}`);
      if (fileData) await deleteFile(image, fileData.sha, `포토갤러리 사진 삭제: ${removed.caption || removed.date}`);
    } catch (e) { /* 파일 삭제 실패는 무시 (목록에서는 이미 제거됨) */ }
  }
}

// ---------- 초기화 ----------

document.addEventListener('DOMContentLoaded', async () => {
  const tokenInput = $('#gh-token');
  const tokenStatus = $('#token-status');
  const savedToken = getToken();
  if (savedToken) {
    tokenInput.value = savedToken;
    tokenStatus.textContent = '토큰이 저장되어 있습니다.';
  }

  $('#save-token').addEventListener('click', () => {
    const v = tokenInput.value.trim();
    if (!v) { tokenStatus.textContent = '토큰을 입력하세요.'; return; }
    localStorage.setItem(TOKEN_KEY, v);
    tokenStatus.textContent = '토큰이 저장되었습니다. (이 브라우저에만 저장됩니다)';
    renderNoticeList();
    renderInstagramList();
    renderGalleryList();
  });

  $('#clear-token').addEventListener('click', () => {
    localStorage.removeItem(TOKEN_KEY);
    tokenInput.value = '';
    tokenStatus.textContent = '토큰이 삭제되었습니다.';
  });

  const noticeForm = $('#notice-form');
  const noticeStatus = $('#notice-status');
  const noticeFormTitle = $('#notice-form-title');
  const noticeSubmitBtn = $('#notice-submit-btn');
  const noticeCancelBtn = $('#notice-cancel-edit');
  const noticeExistingAttachment = $('#notice-existing-attachment');
  const noticeRemoveAttachment = $('#notice-remove-attachment');
  const noticeEditIndex = $('#notice-edit-index');

  function resetNoticeFormToAddMode() {
    noticeForm.reset();
    noticeEditIndex.value = '';
    noticeFormTitle.textContent = '새 공지사항 등록';
    noticeSubmitBtn.textContent = '게시하기';
    noticeSubmitBtn.disabled = false;
    noticeCancelBtn.hidden = true;
    noticeExistingAttachment.hidden = true;
    noticeRemoveAttachment.checked = false;
  }

  function dotDateToInputValue(dateStr) {
    const parts = (dateStr || '').split('.').map((p) => p.trim()).filter(Boolean);
    if (parts.length !== 3) return '';
    const [y, m, d] = parts;
    return `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
  }

  async function enterNoticeEditMode(index) {
    hideStatus(noticeStatus);
    const item = await getNotice(index);
    if (!item) return;
    noticeEditIndex.value = String(index);
    $('#notice-date').value = dotDateToInputValue(item.date);
    $('#notice-category').value = item.category;
    $('#notice-title').value = item.title;
    $('#notice-content').value = item.content || '';
    $('#notice-attachment').value = '';
    noticeRemoveAttachment.checked = false;
    noticeExistingAttachment.hidden = !item.attachment;
    noticeFormTitle.textContent = '공지사항 수정';
    noticeSubmitBtn.textContent = '수정하기';
    noticeCancelBtn.hidden = false;
    noticeForm.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  noticeCancelBtn.addEventListener('click', () => resetNoticeFormToAddMode());

  noticeForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    hideStatus(noticeStatus);
    const date = $('#notice-date').value.replace(/-/g, '.');
    const category = $('#notice-category').value;
    const title = $('#notice-title').value.trim();
    const contentText = $('#notice-content').value.trim();
    const attachmentFile = $('#notice-attachment').files[0] || null;
    const editIndex = noticeEditIndex.value;
    const isEdit = editIndex !== '';
    if (!date || !title) { showStatus(noticeStatus, '날짜와 제목을 입력하세요.', 'error'); return; }
    if (attachmentFile && attachmentFile.size > MAX_UPLOAD_BYTES) {
      showStatus(noticeStatus, `파일 용량이 너무 큽니다. GitHub API 제한으로 ${Math.floor(MAX_UPLOAD_BYTES / 1024 / 1024)}MB 이하만 첨부할 수 있습니다.`, 'error');
      return;
    }
    const btn = noticeSubmitBtn;
    btn.disabled = true; btn.textContent = attachmentFile ? '파일 업로드 중…' : (isEdit ? '수정 중…' : '게시 중…');
    try {
      if (isEdit) {
        await updateNotice(Number(editIndex), date, category, title, contentText, attachmentFile, noticeRemoveAttachment.checked);
        showStatus(noticeStatus, '공지사항이 수정되었습니다. 30~60초 후 사이트에 반영됩니다.', 'success');
      } else {
        await addNotice(date, category, title, contentText, attachmentFile);
        showStatus(noticeStatus, '공지사항이 등록되었습니다. 30~60초 후 사이트에 반영됩니다.', 'success');
      }
      resetNoticeFormToAddMode();
      await renderNoticeList();
    } catch (err) {
      showStatus(noticeStatus, err.message, 'error');
      btn.disabled = false; btn.textContent = isEdit ? '수정하기' : '게시하기';
    }
  });

  $('#notice-admin-list').addEventListener('click', async (e) => {
    const editBtn = e.target.closest('[data-edit-notice]');
    if (editBtn) {
      await enterNoticeEditMode(Number(editBtn.dataset.editNotice));
      return;
    }
    const btn = e.target.closest('[data-delete-notice]');
    if (!btn) return;
    if (!confirm('이 공지사항을 삭제할까요?')) return;
    btn.disabled = true;
    try {
      await deleteNotice(Number(btn.dataset.deleteNotice));
      if (noticeEditIndex.value === String(btn.dataset.deleteNotice)) resetNoticeFormToAddMode();
      await renderNoticeList();
    } catch (err) {
      alert(err.message);
      btn.disabled = false;
    }
  });

  const instagramForm = $('#instagram-form');
  const instagramStatus = $('#instagram-status');
  const instagramDate = $('#instagram-date');
  const setTodayDate = () => {
    const d = new Date();
    instagramDate.value = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  setTodayDate();
  instagramForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    hideStatus(instagramStatus);
    const url = normalizeInstagramUrl($('#instagram-url').value);
    const date = instagramDate.value.replace(/-/g, '.');
    const caption = $('#instagram-caption').value.trim();
    if (!url) {
      showStatus(instagramStatus, '인스타그램 게시물 링크가 아닙니다. 게시물의 공유 → 링크 복사로 받은 주소(https://www.instagram.com/p/… 또는 /reel/…)를 붙여넣으세요.', 'error');
      return;
    }
    if (!date) { showStatus(instagramStatus, '날짜를 입력하세요.', 'error'); return; }
    const btn = instagramForm.querySelector('button[type="submit"]');
    btn.disabled = true; btn.textContent = '게시 중…';
    try {
      await addInstagramPost(date, url, caption);
      showStatus(instagramStatus, '게시물이 등록되었습니다. 30~60초 후 사이트에 반영됩니다.', 'success');
      instagramForm.reset();
      setTodayDate();
      await renderInstagramList();
    } catch (err) {
      showStatus(instagramStatus, err.message, 'error');
    } finally {
      btn.disabled = false; btn.textContent = '게시하기';
    }
  });

  $('#instagram-admin-list').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-delete-instagram]');
    if (!btn) return;
    if (!confirm('이 게시물을 사이트에서 내릴까요? (인스타그램의 원본 게시물은 그대로 남습니다)')) return;
    btn.disabled = true;
    try {
      await deleteInstagramPost(Number(btn.dataset.deleteInstagram));
      await renderInstagramList();
    } catch (err) {
      alert(err.message);
      btn.disabled = false;
    }
  });

  const galleryForm = $('#gallery-form');
  const galleryStatus = $('#gallery-status');
  const galleryFormTitle = $('#gallery-form-title');
  const gallerySubmitBtn = $('#gallery-submit-btn');
  const galleryCancelBtn = $('#gallery-cancel-edit');
  const galleryImageHint = $('#gallery-image-hint');
  const galleryEditIndex = $('#gallery-edit-index');
  const galleryPhotosField = $('#gallery-edit-photos-field');
  const galleryPhotosEl = $('#gallery-edit-photos');
  let gallerySnapshot = null;   // 수정 화면을 열 때 읽은 게시물
  let galleryPhotos = [];       // [{ path, removed }] — 화면 순서 = 저장 순서

  function renderEditPhotos() {
    const coverAt = galleryPhotos.findIndex((p) => !p.removed);
    galleryPhotosEl.innerHTML = galleryPhotos.map((p, i) => {
      const src = encodeURI(p.path);
      const raw = `https://raw.githubusercontent.com/${REPO_OWNER}/${REPO_NAME}/${BRANCH}/${src}`;
      const isCover = i === coverAt;
      return `
        <figure class="photo-tile${isCover ? ' is-cover' : ''}${p.removed ? ' is-removed' : ''}">
          <img src="${src}" alt="${i + 1}번째 사진" loading="lazy" onerror="this.onerror=null; this.src='${raw}'">
          ${isCover ? '<span class="photo-badge">대표</span>' : ''}${p.removed ? '<span class="photo-badge">삭제 예정</span>' : ''}
          <div class="photo-actions">
            ${p.removed
              ? `<button type="button" data-photo-restore="${i}">되살리기</button>`
              : `<button type="button" data-photo-cover="${i}" ${isCover ? 'disabled' : ''}>대표로</button>
                 <button type="button" class="is-danger" data-photo-remove="${i}">삭제</button>`}
          </div>
        </figure>`;
    }).join('');
  }

  galleryPhotosEl.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.photoCover) {
      const [moved] = galleryPhotos.splice(Number(b.dataset.photoCover), 1);
      galleryPhotos.unshift(moved);
    } else if (b.dataset.photoRemove) {
      galleryPhotos[Number(b.dataset.photoRemove)].removed = true;
    } else if (b.dataset.photoRestore) {
      galleryPhotos[Number(b.dataset.photoRestore)].removed = false;
    }
    renderEditPhotos();
  });

  function resetGalleryFormToAddMode() {
    galleryForm.reset();
    galleryEditIndex.value = '';
    galleryFormTitle.textContent = '새 게시물 등록';
    gallerySubmitBtn.textContent = '게시하기';
    gallerySubmitBtn.disabled = false;
    galleryCancelBtn.hidden = true;
    galleryImageHint.textContent = '(여러 장 선택 가능)';
    gallerySnapshot = null;
    galleryPhotos = [];
    galleryPhotosEl.innerHTML = '';
    galleryPhotosField.hidden = true;
  }

  async function enterGalleryEditMode(index) {
    hideStatus(galleryStatus);
    const item = await getGalleryPost(index);
    if (!item) return;
    gallerySnapshot = item;
    galleryPhotos = galleryImagesOf(item).map((path) => ({ path, removed: false }));
    renderEditPhotos();
    galleryPhotosField.hidden = false;
    galleryEditIndex.value = String(index);
    $('#gallery-date').value = dotDateToInputValue(item.date);
    $('#gallery-caption').value = item.caption || '';
    $('#gallery-image').value = '';
    galleryFormTitle.textContent = '게시물 수정';
    gallerySubmitBtn.textContent = '수정하기';
    galleryCancelBtn.hidden = false;
    galleryImageHint.textContent = '(선택, 새로 고르면 기존 사진 뒤에 이어서 추가됩니다)';
    galleryForm.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  galleryCancelBtn.addEventListener('click', () => resetGalleryFormToAddMode());

  galleryForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    hideStatus(galleryStatus);
    const date = $('#gallery-date').value.replace(/-/g, '.');
    const caption = $('#gallery-caption').value.trim();
    const files = [...$('#gallery-image').files];
    const editIndex = galleryEditIndex.value;
    const isEdit = editIndex !== '';
    if (!date || (!isEdit && !files.length)) {
      showStatus(galleryStatus, isEdit ? '날짜를 입력하세요.' : '날짜와 사진 파일을 선택하세요.', 'error');
      return;
    }
    const keep = galleryPhotos.filter((p) => !p.removed).map((p) => p.path);
    const removedCount = galleryPhotos.length - keep.length;
    if (isEdit && !keep.length && !files.length) {
      showStatus(galleryStatus, '사진을 최소 1장 남겨 주세요. 게시물 전체를 지우려면 오른쪽 목록의 \'삭제\'를 사용하세요.', 'error');
      return;
    }
    if (isEdit && removedCount && !confirm(`사진 ${removedCount}장을 삭제합니다. 저장하면 되돌릴 수 없습니다. 계속할까요?`)) return;
    const oversized = files.find((f) => f.size > MAX_UPLOAD_BYTES);
    if (oversized) {
      showStatus(galleryStatus, `"${oversized.name}" 파일 용량이 너무 큽니다. GitHub API 제한으로 장당 ${Math.floor(MAX_UPLOAD_BYTES / 1024 / 1024)}MB 이하만 업로드할 수 있습니다.`, 'error');
      return;
    }
    const btn = gallerySubmitBtn;
    btn.disabled = true;
    btn.textContent = files.length > 1 ? `업로드 중… (1/${files.length})` : (isEdit ? '수정 중…' : '업로드 중…');
    try {
      if (isEdit) {
        await updateGalleryPost(Number(editIndex), gallerySnapshot, keep, date, caption, files, (done, total) => {
          btn.textContent = `업로드 중… (${done}/${total})`;
        });
        showStatus(galleryStatus, '게시물이 수정되었습니다. 30~60초 후 사이트에 반영됩니다.', 'success');
      } else {
        await addGalleryPhotos(date, caption, files, (done, total) => {
          btn.textContent = `업로드 중… (${done}/${total})`;
        });
        showStatus(galleryStatus, `사진 ${files.length}장이 등록되었습니다. 30~60초 후 사이트에 반영됩니다.`, 'success');
      }
      resetGalleryFormToAddMode();
      await renderGalleryList();
    } catch (err) {
      showStatus(galleryStatus, err.message, 'error');
      btn.disabled = false; btn.textContent = isEdit ? '수정하기' : '게시하기';
    }
  });

  $('#gallery-admin-list').addEventListener('click', async (e) => {
    const editBtn = e.target.closest('[data-edit-gallery]');
    if (editBtn) {
      await enterGalleryEditMode(Number(editBtn.dataset.editGallery));
      return;
    }
    const btn = e.target.closest('[data-delete-gallery]');
    if (!btn) return;
    if (!confirm('이 사진을 삭제할까요?')) return;
    btn.disabled = true;
    try {
      await deleteGalleryPhoto(Number(btn.dataset.deleteGallery));
      if (galleryEditIndex.value === String(btn.dataset.deleteGallery)) resetGalleryFormToAddMode();
      await renderGalleryList();
    } catch (err) {
      alert(err.message);
      btn.disabled = false;
    }
  });

  $('#gallery-admin-list').addEventListener('change', async (e) => {
    const input = e.target.closest('[data-add-gallery-input]');
    if (!input) return;
    const index = Number(input.dataset.addGalleryInput);
    const files = [...input.files];
    if (!files.length) return;
    const oversized = files.find((f) => f.size > MAX_UPLOAD_BYTES);
    if (oversized) {
      alert(`"${oversized.name}" 파일 용량이 너무 큽니다. GitHub API 제한으로 장당 ${Math.floor(MAX_UPLOAD_BYTES / 1024 / 1024)}MB 이하만 업로드할 수 있습니다.`);
      input.value = '';
      return;
    }
    const label = input.closest('label');
    const textEl = label.querySelector('span');
    input.disabled = true;
    try {
      await appendGalleryPhotos(index, files, (done, total) => {
        textEl.textContent = `업로드 중… (${done}/${total})`;
      });
      await renderGalleryList();
    } catch (err) {
      alert(err.message);
      textEl.textContent = '사진 추가';
      input.disabled = false;
    }
  });

  $$('.tab-link').forEach((link) => {
    link.addEventListener('click', (e) => {
      e.preventDefault();
      const name = link.dataset.tab;
      $$('.tab-link').forEach((l) => l.classList.toggle('active', l === link));
      $$('.tab-panel').forEach((p) => { p.hidden = p.dataset.panel !== name; });
    });
  });

  // ---------- 잠금 화면 ----------

  function unlock() {
    localStorage.setItem(UNLOCK_KEY, '1');
    $('#lock-screen').hidden = true;
    $('#admin-content').hidden = false;
    $('#lock-now').hidden = false;
    renderNoticeList();
    renderInstagramList();
    renderGalleryList();
  }

  $('#lock-now').addEventListener('click', () => {
    localStorage.removeItem(UNLOCK_KEY);
    location.reload();
  });

  $('#login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const statusEl = $('#login-status');
    hideStatus(statusEl);
    const pw = $('#login-password').value;
    const btn = e.target.querySelector('button[type="submit"]');
    btn.disabled = true; btn.textContent = '확인 중…';
    try {
      const config = await fetchAdminConfigPublic();
      const hash = await sha256Hex(pw);
      if (config.passwordHash && hash === config.passwordHash) {
        unlock();
      } else {
        showStatus(statusEl, '비밀번호가 올바르지 않습니다.', 'error');
      }
    } finally {
      btn.disabled = false; btn.textContent = '입장하기';
    }
  });

  $('#setup-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const statusEl = $('#setup-status');
    hideStatus(statusEl);
    const token = $('#setup-token').value.trim();
    const pw = $('#setup-password').value;
    const pw2 = $('#setup-password-confirm').value;
    if (pw.length < 4) { showStatus(statusEl, '비밀번호는 4자 이상 입력하세요.', 'error'); return; }
    if (pw !== pw2) { showStatus(statusEl, '비밀번호가 일치하지 않습니다.', 'error'); return; }
    const btn = e.target.querySelector('button[type="submit"]');
    btn.disabled = true; btn.textContent = '설정 중…';
    try {
      localStorage.setItem(TOKEN_KEY, token);
      const hash = await sha256Hex(pw);
      const { sha } = await getJSONFile('data/admin-config.json');
      await putJSONFile('data/admin-config.json', { passwordHash: hash }, sha, '관리자 비밀번호 설정');
      if (tokenInput) tokenInput.value = token;
      if (tokenStatus) tokenStatus.textContent = '토큰이 저장되어 있습니다.';
      unlock();
    } catch (err) {
      showStatus(statusEl, err.message, 'error');
    } finally {
      btn.disabled = false; btn.textContent = '설정하고 시작하기';
    }
  });

  if (localStorage.getItem(UNLOCK_KEY) === '1') {
    unlock();
  } else {
    const config = await fetchAdminConfigPublic();
    $('#lock-loading').hidden = true;
    if (config && config.passwordHash) {
      $('#lock-login').hidden = false;
    } else {
      $('#lock-setup').hidden = false;
    }
  }
});
