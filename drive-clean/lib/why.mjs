// why.mjs — the short value under a row's name (second text line) that says why the row is on the list.
// Rows whose note already is the reason (남은 폴더, 겹친 사본, 임시 파일) get none.
const BY_CATEGORY = { cache: '자동 재생성', installer: '재다운로드 가능', log: '이전 기록', recycle: '삭제한 파일' };
const MONTH_MS = 30.44 * 86400000;

/** Whole months since the row was last used (0 when unknown or in the future). */
export function monthsUnused(it, now = Date.now()) {
  const ms = it?.lastUsedMs || (it?.lastUsed ? Date.parse(it.lastUsed) : 0);
  if (!ms || !Number.isFinite(ms) || ms > now) return 0;
  return Math.floor((now - ms) / MONTH_MS);
}

export function whyOf(it, now = Date.now()) {
  if (!it) return '';
  if (it.action?.type === 'vacuum') return '데이터 유지';        // only empty pages of the database are given back
  if (it.category === 'unused') {
    const m = monthsUnused(it, now);
    if (m < 1) {   // a period in days can list rows under a month old
      const ms = it.lastUsedMs || (it.lastUsed ? Date.parse(it.lastUsed) : 0);
      const days = ms && Number.isFinite(ms) && ms <= now ? Math.floor((now - ms) / 86400000) : 0;
      return days >= 1 ? `${days}일 미사용` : '';
    }
    return m >= 24 ? `${Math.floor(m / 12)}년 미사용` : `${m}개월 미사용`;
  }
  return BY_CATEGORY[it.category] || '';
}
