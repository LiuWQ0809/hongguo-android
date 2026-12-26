import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Home, Search, Bookmark, Download, Settings, Play, Heart, Clock, ChevronRight, ExternalLink, RefreshCw, Film, User, Share2, Bell } from '../components/icons.jsx';
import { getPlaybackPreferences, nativeCall, requestHtml, setPlaybackPreference } from './bridge.mjs';
import { updateCall } from './update-bridge.mjs';
import { CATEGORIES, RANKINGS, createSource } from './source.mjs';
import { createSeasonLookup, parseSeasonTitle, seasonCandidates } from './seasons.mjs';
import { latestSeasonHistory, assertPlaybackRequestSize } from './season-playback.mjs';
import { fetchAppPlayUrl } from './generated/mac-app-source.mjs';
import gplLicense from '../../LICENSE?raw';
import AccountPanel from './AccountPanel.jsx';
import UpdatePanel from './UpdatePanel.jsx';
import Actors from './Actors.jsx';
import MiniPlayer, { useMiniPlayer } from './MiniPlayer.jsx';
import PlaybackCutsSettings from './PlaybackCutsSettings.jsx';
import PhoneNavigationSettings, { readPhoneNavigation, storePhoneNavigation } from './PhoneNavigationSettings.jsx';
import SettingsSearch from './SettingsSearch.jsx';
import { ReservedDetail, ReservationsPage } from './Reservations.jsx';
import CalendarBrowser from './CalendarBrowser.jsx';
import BrowsePage from './BrowsePage.jsx';
import { useReservations } from './use-reservations.mjs';
import { parseSharedLink } from './shared-link.mjs';
import { getSearchSuggestions, rememberCatalogTitles } from '../searchHistory.js';
import { JuguoPage, JuguoSettings, useJuguoSettings } from './JuguoDesktop.jsx';
import { createOfficialSeasonLookup, requestOfficialSeries } from './official-series.mjs';
import { announcementLink, createAnnouncements } from './announcements.mjs';
import { LIBRARY_GENRES, libraryGenre, matchesPersonalTitle } from './personal-list.mjs';
import { completedEpisode, filterHistory, withHistoryHints } from './history-view.mjs';
import { pickSpatialCandidate, pickInitialControl } from './tv-navigation.mjs';

const source = createSource(requestHtml, { fallback: fetchAppPlayUrl,
  nativeDetail: seriesId => nativeCall('nativeSeriesDetail', { seriesId }, 15000),
  searchPage: params => nativeCall('searchQuery', params, 60000),
  newReleases: params => nativeCall('searchNewReleases', params, 30000) });
const seasonLookup = createOfficialSeasonLookup(requestOfficialSeries, createSeasonLookup((keyword, page) => source.search(keyword, page)));
const EMPTY_LIBRARY = { favorites: [], history: [] };
const NAV = [
  { id: 'discover', label: '发现', Icon: Home },
  { id: 'search', label: '搜索', Icon: Search },
  { id: 'library', label: '我的追剧', Icon: Bookmark },
  { id: 'downloads', label: '下载', Icon: Download },
  { id: 'about', label: '关于', Icon: Settings },
];
const PHONE_NAV = [
  { id: 'discover', label: '首页', Icon: Home },
  { id: 'library', label: '追剧', Icon: Bookmark },
  { id: 'about', label: '我的', Icon: User },
  { id: 'reservations', label: '预约', Icon: Bell },
  { id: 'downloads', label: '下载', Icon: Download },
];
const errorText = (error) => error?.message || String(error || '请求未完成，请重试。');
// Native network errors sometimes contain the DNS/CDN peer rather than an
// actionable explanation. Keep other errors (including HTTP status) intact.
const discoverErrorText = error => {
  const text = errorText(error);
  return /^(?:Failed to connect to |Unable to resolve host |No address associated with hostname|Network is unreachable|Connection refused)/i.test(text)
    ? '网络连接失败，请检查设备是否联网，然后重新加载。' : text;
};
// Keep history RPCs ordered across SearchPage unmount/remount. A late old write
// must finish before a newly mounted page reads the persisted native history.
let searchHistoryQueue = Promise.resolve();
const SEARCH_HISTORY_METHODS = new Set(['getSearchHistory', 'addSearchHistory', 'removeSearchHistory', 'clearSearchHistory']);
function requestSearchHistory(method, keyword) {
  if (!SEARCH_HISTORY_METHODS.has(method)) return Promise.reject(new Error('搜索历史操作无效'));
  const request = searchHistoryQueue.then(async () => {
    const result = await nativeCall(method, keyword === undefined ? {} : { keyword });
    const values = result?.keywords;
    if (!Array.isArray(values) || values.length > 20 || values.some((value) => typeof value !== 'string' || !value.length || value.length > 100 || value.trim() !== value) || new Set(values).size !== values.length) throw new Error('设备返回的搜索历史无效，请重新读取。');
    return values.slice();
  });
  searchHistoryQueue = request.catch(() => {});
  return request;
}
const sameSeries = (a, b) => String(a?.seriesId) === String(b?.seriesId);
// The removed source stored 10-digit 99-prefixed IDs in the shared library.
const isRetiredSeriesId = value => /^99[0-9]{8}$/.test(String(value ?? ''));
const timeText = (ms) => { const s = Math.floor((Number(ms) || 0) / 1000); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
const byteText = (bytes) => { const n = Number(bytes) || 0; return n >= 1024 ** 2 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${Math.round(n / 1024)} KB`; };
// Do not duplicate an entire episode list inside library entries or bridge payloads.
const seriesSyncMetadata = value => ({
  ...(Number.isSafeInteger(value?.seasonIndex) && value.seasonIndex >= 0 && value.seasonIndex <= 10000 ? { seasonIndex: value.seasonIndex } : {}),
  ...(typeof value?.multiSeason === 'boolean' ? { multiSeason: value.multiSeason } : {}),
});
const compactSeries = value => { const { seriesId, title, coverUrl, episodeCount, episodeLabel, tags } = value; return { seriesId, title, coverUrl, episodeCount, episodeLabel, tags, ...seriesSyncMetadata(value) }; };
const needsSeriesPoint = (library, series) => !!(library.projection?.historyHasMore && !library.history.some(row => sameSeries(row, series)) || library.projection?.favoritesHasMore && !library.favorites.some(row => sameSeries(row, series)));
const POINT_FAVORITE_ERROR = '当前剧的账号状态暂未读取，请重试详情后再修改追剧。';
const POINT_RESUME_ERROR = '较早的本机进度暂未读取；可以重试详情或手动选集。';
const compactEpisode = ({ vid, index, webAvailable, availability }) => ({ vid, index, webAvailable: !!webAvailable, availability: availability || (webAvailable ? 'available' : 'unknown') });

function Status({ busy, error, onRetry, empty, children, preserve = false, errorTitle = '这次没有加载成功', retryLabel = '重新加载' }) {
  if (preserve) return <>
    {busy ? <div className="state-inline" role="status"><RefreshCw size={18} /><p>正在更新，仍可查看已有内容。</p></div> : error ? <div className="state-inline error-state" role="alert"><p><strong>{errorTitle}</strong><span>{error}，仍显示上次内容。</span></p><button type="button" className="button" onClick={onRetry}><RefreshCw />{retryLabel}</button></div> : null}
    {children}
  </>;
  if (busy) return <div className="skeleton-grid" role="status" aria-label="正在加载">{Array.from({ length: 9 }, (_, i) => <div className="skeleton-item" key={i}><div className="skeleton-card" /><div className="skeleton-line" /><div className="skeleton-line short" /></div>)}</div>;
  if (error) return <div className="state-panel error-state" role="alert"><h2>{errorTitle}</h2><p>{error}</p><button type="button" className="button" onClick={onRetry}><RefreshCw />{retryLabel}</button></div>;
  if (empty) return <div className="state-panel"><Film size={28} /><h2>{empty.title}</h2><p>{empty.text}</p></div>;
  return children;
}

// Byte-CDN covers deliver HEIC when addressed by their original ".image"/".heic"
// extension; the same template serves a WebView-safe webp twin. Used as the last
// resort when the native inline transcode left the raw URL in place (old TVs).
const webpCover = url => typeof url === 'string' && url.length > 6 && url.slice(-5).toLowerCase() === '.heic' ? url.slice(0, -5) + '.webp'
  : typeof url === 'string' && url.length > 7 && url.slice(-6).toLowerCase() === '.image' ? url.slice(0, -6) + '.webp' : null;

function useNativeCover(url) {
  const [decoded, setDecoded] = useState(null);
  useEffect(() => {
    if (!/^https:\/\/[^?#]+\.(?:heic|image)(?:\?|$)/i.test(url || '')) return;
    let live = true;
    nativeCall('coverThumbnail', { url }, 18000).then(src => {
      if (live && typeof src === 'string' && src.startsWith('data:image/jpeg;base64,')) setDecoded({ url, src });
    }).catch(() => {});
    return () => { live = false; };
  }, [url]);
  return decoded?.url === url ? decoded.src : '';
}

function Poster({ item, onOpen, onPlay, history, onDelete, onSelect, selected }) {
  const [failed, setFailed] = useState(false);
  const cover = !item.sourceId && isRetiredSeriesId(item.seriesId) ? '' : item.coverUrl;
  const [src, setSrc] = useState(cover);
  const [nearby, setNearby] = useState(false);
  const decoded = useNativeCover(nearby && failed ? cover : '');
  const artRef = useRef(null);
  const imageRef = useRef(null);
  useEffect(() => { setSrc(cover); setFailed(false); }, [cover]);
  // Start both the request and its deadline when the artwork enters the scroll area.
  useEffect(() => {
    if (!cover || nearby) return undefined;
    const art = artRef.current;
    if (!art || typeof IntersectionObserver !== 'function') { setNearby(true); return undefined; }
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) setNearby(true);
    }, { root: art.closest('.main-content'), rootMargin: '160px 0px' });
    observer.observe(art);
    return () => observer.disconnect();
  }, [cover, nearby]);
  const coverError = useCallback(() => {
    const twin = webpCover(src);
    if (twin) setSrc(twin);
    else setFailed(true);
  }, [src]);
  useEffect(() => {
    if (!nearby || !src || failed) return undefined;
    const timer = setTimeout(() => {
      const image = imageRef.current;
      if (image && !(image.complete && image.naturalWidth > 0)) coverError();
    }, 8000);
    return () => clearTimeout(timer);
  }, [nearby, src, failed, coverError]);
  const play = !onSelect && onPlay && !item.upcoming && !isRetiredSeriesId(item.seriesId) && onPlay;
  const open = () => onSelect ? onSelect(item) : (play || onOpen)(item, history?.vid);
  const label = onSelect ? "选择" : play ? (history ? "继续观看" : "播放") : "打开";
  // 卡片可携带删除入口：外层用可聚焦 div（避免按钮嵌套），删除键独立成按钮并阻断冒泡。
  const card = <div className="poster" role="button" tabIndex={0} aria-label={`${label}${item.title}`} aria-pressed={onSelect ? selected : undefined}
    onClick={event => { if (event.target.closest('.poster-delete')) return; open(); }}
    onKeyDown={event => { if ((event.key !== 'Enter' && event.key !== ' ') || event.target.closest('.poster-delete')) return; event.preventDefault(); open(); }}>
    <span className="poster-art" ref={artRef}>
      {decoded ? <img src={decoded} alt="" /> : !src || failed ? <span className="poster-fallback"><Film size={32} /><span>暂无封面</span></span>
        : nearby ? <img ref={imageRef} src={src} alt="" onError={coverError} /> : null}
      {onSelect && <span className="poster-selection" aria-hidden="true">{selected ? "✓" : "○"}</span>}
      {!!item.rank && <span className="poster-rank" aria-label={`第 ${item.rank} 名`}>{item.rank}</span>}
      {item.episodeLabel || item.episodeCount ? <span className="poster-label">{item.episodeLabel || `${item.episodeCount} 集`}</span> : null}
      {onDelete ? <button type="button" className="poster-delete" onClick={event => { event.stopPropagation(); onDelete(item); }} aria-label={`删除${item.title}的观看记录`}>×</button> : null}
    </span>
    <strong>{item.title || '未命名短剧'}</strong>
    {history ? <span className="poster-caption">看到第 {history.index} 集 · {timeText(history.positionMs)}</span>
      : item.upcoming ? <span className="poster-caption">{item.expected || '即将上线'}</span>
      : item.tags?.length ? <span className="poster-caption">{item.tags.slice(0, 2).join(' / ')}</span> : null}
    {play && history?.durationMs > 0 && <progress className="poster-progress" aria-label="已看进度" max={history.durationMs} value={history.positionMs || 0} />}
    {history?.hint ? <span className="poster-hint">{history.hint}</span> : null}
  </div>;
  return play && !history ? <div className="poster-cell">{card}
    <button className="poster-detail-link" type="button" onClick={() => onOpen(item)} aria-label={`打开${item.title}详情`}>详情</button>
  </div> : card;
}

function PosterGrid({ items, onOpen, onPlay, history = false, onDelete, selection, onSelect }) {
  return <div className="poster-grid">{items.map((item, index) => <Poster key={`${item.seriesId}-${index}`} item={item} onOpen={onOpen} onPlay={onPlay} history={history ? item : null} onDelete={onDelete} onSelect={onSelect} selected={selection?.includes(item.seriesId)} />)}</div>;
}

function RankingPage({ rank, onOpen, onPlay }) {
  const [page, setPage] = useState(1);
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState({ busy: true });
  useEffect(() => {
    let live = true;
    setState({ busy: true });
    source.ranking(rank.id, page).then(result => { if (live) setState(result); },
      cause => { if (live) setState({ error: discoverErrorText(cause) }); });
    return () => { live = false; };
  }, [rank.id, page, attempt]);
  const turn = target => { setState({ busy: true }); setPage(target); };
  return <>
    <div className="home-section-head"><h2>{rank.label}</h2></div>
    {!!state.updated && <p className="result-caption" role="status">{state.updated}</p>}
    <Status busy={state.busy} error={state.error} onRetry={() => setAttempt(value => value + 1)}
      empty={!state.items?.length && { title: '榜单暂无内容', text: '请稍后再试。' }}>
      <PosterGrid items={state.items || []} onOpen={onOpen} onPlay={onPlay} />
    </Status>
    {!!state.items?.length && <div className="pagination" aria-label="榜单分页">
      <button className="button" disabled={page <= 1} onClick={() => turn(page - 1)}>上一页</button>
      <span>第 {page} / {state.totalPages} 页</span>
      <button className="button" disabled={page >= state.totalPages} onClick={() => turn(page + 1)}>下一页</button>
    </div>}
  </>;
}

function Discover({ onOpen, onPlay, onRecommend, library, onSearch, onUpdates, polishUi, startSection }) {
  const [section, setSection] = useState(startSection || 'recommend');
  const [rank, setRank] = useState(RANKINGS[0]);
  const reservationRank = RANKINGS.find(item => item.id === 'subscribe-drama');
  const [category, setCategory] = useState(CATEGORIES[0]?.id || 'all');
  const [page, setPage] = useState(1);
  const [reload, setReload] = useState(0);
  const [state, setState] = useState({ busy: true, items: [], category, page: 1 });
  const [update, setUpdate] = useState(null);
  const generation = useRef(0), fetching = useRef(false), refreshCatalog = useRef(false);
  // Per-category positions: switching back resumes the last browsed batch.
  const positions = useRef({});
  // A slim home banner when a newer build is published; taps jump to the updater.
  useEffect(() => {
    let alive = true;
    const receive = value => { if (alive && value && typeof value.state === 'string') setUpdate(value.versionCode > value.installedCode && ['available', 'ready'].includes(value.state) ? value : null); };
    updateCall('status').then(receive).catch(() => { });
    const changed = event => receive(event.detail);
    window.addEventListener('androidupdateschanged', changed);
    return () => { alive = false; window.removeEventListener('androidupdateschanged', changed); };
  }, []);
  // The official app recommendation feed drives the home grid; the web catalog
  // categories stay as the visible fallback when the feed cannot be reached.
  const [feed, setFeed] = useState(null);
  const [feedError, setFeedError] = useState(false);
  const feedGen = useRef(0);
  const loadFeed = (offset, sessionId, append, genre) => {
    const current = ++feedGen.current;
    setFeed(previous => append && previous?.items?.length ? { ...previous, busy: true } : { busy: true, items: [], genres: previous?.genres || [] });
    nativeCall('homeFeed', { offset, sessionId, genre: genre || 'short_play' }).then(result => {
      if (feedGen.current !== current) return;
      const rows = Array.isArray(result?.items) ? result.items : [];
      const items = rows.map(row => ({
        seriesId: String(row?.series_id || ''), title: String(row?.title || ''),
        coverUrl: String(row?.cover || ''), description: String(row?.description || ''),
        episodeCount: Number(row?.episode_count) || 0, tags: Array.isArray(row?.tags) ? row.tags.slice(0, 4) : [],
      })).filter(row => /^\d{1,30}$/.test(row.seriesId) && row.title);
      if (!items.length) throw new Error('红果首页推荐暂无内容');
      const genres = Array.isArray(result?.genres) && result.genres.length >= 2
        ? result.genres.map(chip => ({ id: String(chip?.id || ''), label: String(chip?.label || '') })).filter(chip => /^[a-z_]{1,30}$/.test(chip.id) && chip.label)
        : [];
      setFeed(previous => {
        const base = append && previous?.items?.length ? previous.items : [];
        const seen = new Set(base.map(row => row.seriesId));
        const merged = base.concat(items.filter(row => !seen.has(row.seriesId)));
        const nextOffset = Number(result.offset) || 0, nextSession = String(result.sessionId || '');
        const firstPage = append ? previous?.firstPage : {
          items, cursor: result.hasMore && nextOffset > 0
            ? { offset: nextOffset, sessionId: nextSession, genre: genre || 'short_play' } : null,
        };
        return { busy: false, items: merged, firstPage, offset: nextOffset, sessionId: nextSession, hasMore: result.hasMore === true, error: '', genres: genres.length ? genres : previous?.genres || [], genre: genre || 'short_play' };
      });
    }).catch(() => {
      if (feedGen.current !== current) return;
      if (append) {
        setFeed(previous => ({ ...previous, busy: false, error: '下一批推荐暂未加载，请重试。' }));
      } else { setFeed(null); setFeedError(true); }
    });
  };
  useEffect(() => { loadFeed(0, '', false, 'short_play'); }, []);
  const feedChips = feed?.genres?.length ? feed.genres
    : [{ id: 'short_play', label: '真人剧' }, { id: 'comic_series', label: '漫剧' }, { id: 'ai_series', label: 'AI剧' }];
  useEffect(() => {
    if (!feedError) return;
    const current = ++generation.current;
    fetching.current = true;
    const previous = state.category === category ? state : { items: [], category, page: 1 };
    setState({ ...previous, busy: true, error: '', requestedPage: page });
    const refresh = refreshCatalog.current;
    refreshCatalog.current = false;
    Promise.resolve().then(() => source.catalog(category, page, { refresh })).then((result) => {
      if (generation.current !== current) return;
      if (!Array.isArray(result?.items)) throw new Error('来源返回的片单无效，请重试。');
      if (result.page !== undefined && result.page !== page) throw new Error('来源返回的片单页码不一致，请重试。');
      if (!result.items.length && previous.items.length) throw new Error('这次未返回片单，请重试。');
      fetching.current = false;
      positions.current[category] = result.page || page;
      setState({ ...result, category, requestedPage: page, page: result.page || page, busy: false });
    }).catch((error) => {
      if (generation.current !== current) return;
      fetching.current = false;
      setState({ ...previous, busy: false, error: discoverErrorText(error), requestedPage: page });
    });
    return () => { generation.current++; };
  }, [category, page, reload, feedError]);
  // A changed query never renders the previous query's cards or page controls,
  // including the render before its effect has started.
  const shown = state.category === category ? state : { busy: true, items: [], page: 1 };
  const visiblePage = shown.page || 1;
  const loadPage = (target, refresh = false) => {
    if (fetching.current || target < 1) return;
    fetching.current = true; generation.current++;
    refreshCatalog.current = refresh;
    setState(previous => ({ ...previous, busy: true, error: '', requestedPage: target }));
    setPage(target); setReload(value => value + 1);
  };
  const changeCategory = (value) => {
    if (value === category) return;
    generation.current++; fetching.current = true; refreshCatalog.current = false;
    const remembered = positions.current[value] || 1;
    setState({ busy: true, items: [], category: value, page: remembered, requestedPage: remembered });
    setCategory(value); setPage(remembered);
  };
  // 换一批 advances the current category to its real next page and wraps at the end.
  const nextBatch = () => {
    const next = shown.totalPages ? (visiblePage >= shown.totalPages ? 1 : visiblePage + 1) : visiblePage + 1;
    loadPage(next);
  };
  // Keep real in-progress episodes above the recommendation catalogue.
  const continueRows = useMemo(() => filterHistory(library?.history || [], 'watching'), [library?.history]);
  const feedMode = feed !== null;
  const picks = [...new Map((feedMode ? feed.firstPage?.items || [] : shown.items)
    .filter(item => /^\d{6,30}$/.test(item.seriesId) && !item.upcoming && !isRetiredSeriesId(item.seriesId))
    .map(item => [item.seriesId, item])).values()].slice(0, 50);
  const searchButton = <button type="button" className="home-search" onClick={onSearch}><Search size={17} /><span>搜索短剧名称</span></button>;
  return <>
    <h1 className="visually-hidden">发现短剧</h1>
    {update && <button type="button" className="home-update" onClick={onUpdates}><RefreshCw size={16} /><span>新版本 {update.versionName} 已发布 · 查看更新</span></button>}
    {onSearch && searchButton}
    {onPlay && <div className="section-tabs theater-tabs" role="group" aria-label="剧场入口">
      {[['recommend', '推荐'], ['browse', '找剧'], ['rank', '榜单'], ['new', '上新'], ['reserve', '预约榜']].map(([id, label]) =>
        <button key={id} type="button" aria-pressed={section === id} onClick={() => setSection(id)}>{label}</button>)}
    </div>}
    {section === 'rank' ? <>
      <label className="ranking-filter"><span>榜单类型</span>
        <select value={rank.id} onChange={event => setRank(RANKINGS.find(item => item.id === event.target.value))}>
          {RANKINGS.filter(item => item !== reservationRank).map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
        </select>
      </label>
      <RankingPage key={rank.id} rank={rank} onOpen={onOpen} onPlay={onPlay} />
    </> : section === 'browse' ? <BrowsePage PosterGrid={PosterGrid} Status={Status} onOpen={onOpen} onPlay={onPlay} />
      : section === 'new' ? <CalendarBrowser PosterGrid={PosterGrid} Status={Status} onOpen={onOpen} onPlay={onPlay} />
      : section === 'reserve' ? <RankingPage key={reservationRank.id} rank={reservationRank} onOpen={onOpen} /> : <>
    {feedMode && <div className="category-tabs" role="group" aria-label="短剧分类">{feedChips.map(chip => <button key={chip.id} aria-pressed={feed.genre === chip.id} disabled={!!feed.busy} onClick={() => loadFeed(0, '', false, chip.id)}>{chip.label}</button>)}</div>}
    {feedError && <div className="category-tabs" role="group" aria-label="短剧分类">{CATEGORIES.map((item) => <button key={item.id} aria-pressed={item.id === category} onClick={() => changeCategory(item.id)}>{item.label}</button>)}</div>}
    {!!continueRows.length && <section className="home-continue" aria-label="继续观看">
      <h2>继续观看</h2>
      <div className="home-continue-row"><PosterGrid items={continueRows} onOpen={onOpen} onPlay={onPlay} history /></div>
    </section>}
    {onRecommend && picks.length > 1 && <button type="button" className="recommend-entry" onClick={() => onRecommend(picks, feed?.firstPage?.cursor)}>
      <DetailCover key={picks[0].seriesId} url={picks[0].coverUrl} />
      <span><strong>开始刷剧</strong><span>{picks[0].title}</span><small>上下滑切换作品</small></span>
      <Play size={24} />
    </button>}
    {feedMode ? <>
      <div className="home-section-head"><h2>为你推荐</h2></div>
      <Status busy={!!feed.busy && !feed.items.length} error={feed.error || ''} preserve={!!feed.items.length} onRetry={() => loadFeed(0, '', false, feed.genre)} empty={!feed.items.length && { title: '暂时没有推荐内容', text: '稍后再来看看，或用搜索找到想看的短剧。' }}>
        <PosterGrid items={feed.items} onOpen={onOpen} onPlay={onPlay} />
      </Status>
      {!!feed.items.length && <div className="home-more">
        {feed.busy ? <span className="home-more-note">正在加载…</span>
          : feed.hasMore ? <button type="button" className="button" onClick={() => loadFeed(feed.offset, feed.sessionId, true, feed.genre)}>加载更多推荐</button>
            : <span className="home-more-note">推荐已经刷到底了 · 点上方分类搜索更多</span>}
      </div>}
    </> : <>
      <div className="home-section-head">
        <h2>为你推荐</h2>
        <button type="button" className="home-next" disabled={shown.busy} aria-label="换一批片单" onClick={nextBatch}><RefreshCw size={15} /><span>换一批</span></button>
      </div>
      <Status busy={shown.busy} error={shown.error} preserve={!!shown.items.length} onRetry={() => loadPage(shown.requestedPage || page, true)} empty={!shown.items.length && { title: '这个分类暂时没有内容', text: '试试其他分类，或稍后回来查看。' }}>
        <PosterGrid items={shown.items} onOpen={onOpen} onPlay={onPlay} />
      </Status>
      {(!!shown.items.length || !shown.busy && !shown.error) && <div className="pagination" aria-label="分页"><button className="button" disabled={shown.busy || visiblePage <= 1} onClick={() => loadPage(visiblePage - 1)}>上一页</button><span>第 {visiblePage} 页{shown.totalPages ? ` / ${shown.totalPages}` : ''}{shown.busy ? ' · 读取中' : shown.error && shown.requestedPage !== visiblePage ? ` · 第 ${shown.requestedPage} 页未加载` : ''}</span><button className="button" disabled={shown.busy || !!shown.error || (shown.totalPages ? visiblePage >= shown.totalPages : !shown.items.length)} onClick={() => loadPage(visiblePage + 1)}>下一页</button></div>}
    </>}
    </>}
  </>;
}

function SharedLinkEntry({ onOpen }) {
  const [opened, setOpened] = useState(false);
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const editRevision = useRef(0), input = useRef(null);
  useEffect(() => { if (opened) input.current?.focus(); }, [opened]);
  const close = () => { editRevision.current++; setOpened(false); setText(''); setError(''); };
  const paste = async () => {
    setOpened(true); setError('');
    const revision = ++editRevision.current;
    try {
      const value = await nativeCall('readShareClipboard', {}, 5000);
      if (editRevision.current === revision) setText(value.text.trim());
    } catch { /* Manual paste remains available. */ }
  };
  const submit = event => {
    event.preventDefault();
    try { onOpen(parseSharedLink(text, { allowId: true })); close(); }
    catch (cause) { setError(errorText(cause)); }
  };
  if (!opened) return <button className="button" type="button" onClick={paste}>粘贴链接</button>;
  return <form className="search-form" onSubmit={submit}>
    <label htmlFor="shared-drama-link">红果分享链接或剧集 ID</label>
    <div className="search-controls"><input ref={input} id="shared-drama-link" value={text} maxLength={4096} enterKeyHint="go"
      onChange={event => { editRevision.current++; setText(event.target.value); setError(''); }} />
      <button className="button primary" type="submit" disabled={!text.trim()}>打开</button>
      <button className="button" type="button" onClick={close}>取消</button></div>
    {error && <p className="text-error" role="alert">{error}</p>}
  </form>;
}

function SearchPage({ onOpen, onPlay, onBrowse, onActors, onBack, onShareLink, initialActor }) {
  const [keyword, setKeyword] = useState(initialActor || '');
  const [query, setQuery] = useState(initialActor || '');
  const [page, setPage] = useState(1);
  const [reload, setReload] = useState(0);
  const [state, setState] = useState({ items: [], busy: false });
  const [history, setHistory] = useState({ keywords: [], busy: true, error: '' });
  const [confirmClear, setConfirmClear] = useState(false);
  const suggestions = onPlay && keyword.trim() && keyword.trim() !== query
    ? getSearchSuggestions(keyword, history.keywords).slice(0, 6) : [];
  const generation = useRef(0);
  const fetching = useRef(false);
  const refreshSearch = useRef(false);
  const results = useRef(null);
  const pageFocus = useRef(null);
  const historyVersion = useRef(0);
  const mounted = useRef(false);
  const input = useRef(null);
  const historyList = useRef(null);
  const clearButton = useRef(null);
  const confirmButton = useRef(null);
  const updateHistory = useCallback(async (method, value) => {
    const version = ++historyVersion.current;
    if (mounted.current) setHistory((previous) => ({ ...previous, busy: true, error: '' }));
    try {
      const keywords = await requestSearchHistory(method, value);
      if (!mounted.current) return;
      if (method === 'clearSearchHistory') setConfirmClear(false);
      if (version !== historyVersion.current) {
        // Mutations are serialized: even an older confirmed commit is the right
        // fallback if the newer queued mutation later fails. A stale read is not.
        if (method !== 'getSearchHistory') setHistory((previous) => ({ ...previous, keywords }));
        return;
      }
      setHistory({ keywords, busy: false, error: '' });
      if (method === 'clearSearchHistory' || method === 'removeSearchHistory') requestAnimationFrame(() => {
        if (!mounted.current || version !== historyVersion.current) return;
        (method === 'removeSearchHistory' ? historyList.current?.querySelector('.history-keyword') : null)?.focus();
        if (method === 'clearSearchHistory' || !keywords.length) input.current?.focus();
      });
    } catch (error) {
      if (!mounted.current || version !== historyVersion.current) return;
      const context = method === 'getSearchHistory' ? '搜索历史读取失败' : method === 'addSearchHistory' ? '搜索已提交，但历史保存失败' : method === 'removeSearchHistory' ? '删除搜索历史未成功' : '清空搜索历史未成功';
      setHistory((previous) => ({ ...previous, busy: false, error: `${context}：${errorText(error)}` }));
    }
  }, []);
  useEffect(() => {
    mounted.current = true;
    updateHistory(initialActor ? 'addSearchHistory' : 'getSearchHistory', initialActor);
    return () => { mounted.current = false; historyVersion.current++; };
  }, [initialActor, updateHistory]);
  useEffect(() => { if (confirmClear) confirmButton.current?.focus(); }, [confirmClear]);
  useEffect(() => {
    const current = ++generation.current;
    if (!query) return;
    fetching.current = true;
    const previous = state.query === query ? state : { items: [], query, page: 1 };
    setState({ ...previous, busy: true, error: '', errorCode: undefined, requestedPage: page });
    const refresh = refreshSearch.current;
    refreshSearch.current = false;
    // Pager validation can reject synchronously (for example an expired cursor).
    Promise.resolve().then(() => source.search(query, page, { refresh })).then((result) => {
      if (generation.current !== current) return;
      if (!Array.isArray(result?.items)) throw new Error('来源返回的搜索结果无效，请重试。');
      if (result.page !== undefined && result.page !== page) throw new Error('来源返回的搜索页码不一致，请重试。');
      if (!result.items.length && previous.items.length) {
        // A valid empty terminal page is cached by the pager. Retrying it as a
        // transport failure would loop forever; retain the last useful page and
        // remember this boundary when returning through earlier cached pages.
        if (result.hasMore === false && page > (previous.page || 1)) {
          fetching.current = false;
          setState({ ...previous, busy: false, error: '', errorCode: undefined, hasMore: false,
            endBeforePage: Math.min(previous.endBeforePage || page, page), requestedPage: previous.page || 1,
            notice: [previous.notice, `没有更多结果，仍显示第 ${previous.page || 1} 页。`].filter(Boolean).join(' ') });
          return;
        }
        throw new Error('这次未返回搜索结果，请重试。');
      }
      fetching.current = false;
      const atKnownEnd = previous.endBeforePage && page + 1 >= previous.endBeforePage;
      rememberCatalogTitles(result.items.map(item => ({ series_title: item.title })));
      setState({ ...result, query, page: result.page || page, requestedPage: page, busy: false,
        endBeforePage: previous.endBeforePage,
        ...(atKnownEnd ? { hasMore: false, notice: [result.notice, `没有更多结果，仍显示第 ${page} 页。`].filter(Boolean).join(' ') } : {}) });
    }).catch((error) => {
      if (generation.current !== current) return;
      fetching.current = false;
      setState({ ...previous, busy: false, query, requestedPage: page, error: errorText(error), errorCode: error?.code });
    });
    return () => { generation.current++; };
  }, [query, page, reload]);
  useEffect(() => {
    if (state.busy || !pageFocus.current) return;
    const previous = pageFocus.current;
    pageFocus.current = null;
    // A disabled paging button may lose focus while loading. Restore remote
    // navigation to the new results, unless the user moved elsewhere meanwhile.
    if (!results.current || results.current.closest('[hidden]') || (document.activeElement !== previous && document.activeElement !== document.body)) return;
    const next = results.current.querySelector('.poster, .error-state button, .search-pagination button:not(:disabled)');
    next?.focus();
    next?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [state.busy]);
  const runSearch = (raw) => {
    const value = raw.trim();
    if (!value || value.length > 100) return;
    // Invalidate immediately, before effects run: an older keyword/page reply
    // must not replace a just-submitted search. Repeating a word starts at page 1.
    generation.current++;
    fetching.current = true;
    refreshSearch.current = true;
    pageFocus.current = null;
    setState(previous => previous.query === value ? { ...previous, busy: true, error: '', errorCode: undefined, endBeforePage: undefined, requestedPage: 1 } : { busy: true, items: [], query: value, page: 1, requestedPage: 1 });
    setKeyword(value); setQuery(value); setPage(1); setReload((n) => n + 1);
    updateHistory('addSearchHistory', value);
  };
  const visiblePage = state.page || 1;
  const loadPage = (nextPage, refresh = false) => {
    if (fetching.current || nextPage < 1) return;
    fetching.current = true;
    refreshSearch.current = refresh;
    generation.current++;
    pageFocus.current = results.current?.contains(document.activeElement) ? document.activeElement : null;
    setState(previous => ({ ...previous, busy: true, error: '', errorCode: undefined, requestedPage: nextPage }));
    setPage(nextPage); setReload((n) => n + 1);
  };
  const submit = (event) => { event.preventDefault(); runSearch(keyword); };
  const cancelClear = () => { setConfirmClear(false); clearButton.current?.focus(); };
  return <>
    <header className={onPlay ? 'visually-hidden' : 'page-heading'}><h1>搜索短剧</h1></header>
    {onBack && <button type="button" className="back-button" onClick={onBack}>
      <ChevronRight size={20} />{initialActor ? '返回演员' : '返回首页'}
    </button>}
    <form className="search-form" onSubmit={submit}><label className={onPlay ? 'visually-hidden' : undefined} htmlFor="search-keyword">短剧名称</label><div className="search-controls"><input ref={input} id="search-keyword" type="search" autoFocus={!!onPlay && !initialActor} value={keyword} onChange={(event) => setKeyword(event.target.value)} placeholder="搜索短剧名称" maxLength={100} enterKeyHint="search" /><button className="button primary" type="submit" disabled={!keyword.trim()}><Search />搜索</button></div></form>
    {!!suggestions.length && <ul className="search-history-list" aria-label="本机搜索联想">
      {suggestions.map(({ term, source }) => <li key={term}><button type="button" className="history-keyword"
        aria-label={`搜索建议：${term}，${source}`} onClick={() => runSearch(term)}>{term}</button></li>)}
    </ul>}
    {onShareLink && !initialActor && <SharedLinkEntry onOpen={onShareLink} />}
    {onBrowse && !query && <nav className="search-shortcuts" aria-label="搜索快捷入口">
      {onActors && <button type="button" className="button" onClick={onActors}><User size={16} />演员</button>}
      {[['browse', '筛选找剧'], ['rank', '榜单'], ['new', '上新'], ['reserve', '预约榜']].map(([id, label]) =>
        <button key={id} type="button" className="button" onClick={() => onBrowse(id)}>{label}</button>)}
    </nav>}
    <section className="search-history" aria-labelledby="search-history-title" aria-busy={history.busy}>
      <header><h2 id="search-history-title">最近搜索</h2><button ref={clearButton} className="history-clear" type="button" disabled={history.busy || !history.keywords.length} onClick={() => setConfirmClear(true)} aria-expanded={confirmClear} aria-controls="search-history-confirm">清空</button></header>
      {confirmClear && <div id="search-history-confirm" className="search-history-confirm" role="group" aria-label="确认清空搜索历史"><p>清空这台设备上的全部搜索历史？</p><div><button ref={confirmButton} className="button" type="button" disabled={history.busy} onClick={() => updateHistory('clearSearchHistory')}>{history.busy ? '正在更新…' : '确认清空'}</button><button className="button" type="button" disabled={history.busy} onClick={cancelClear}>取消</button></div></div>}
      {history.busy && <p className="history-note" role="status">正在更新搜索历史…</p>}
      {history.error && <div className="search-history-error" role="alert"><p>{history.error}</p><button type="button" className="history-clear" disabled={history.busy} onClick={() => updateHistory('getSearchHistory')}>重新读取</button></div>}
      {!!history.keywords.length && <ul ref={historyList} className="search-history-list">{history.keywords.map((value) => <li key={value}><button type="button" className="history-keyword" onClick={() => runSearch(value)} aria-label={`搜索：${value}`}>{value}</button><button type="button" className="history-remove" disabled={history.busy} onClick={() => updateHistory('removeSearchHistory', value)} aria-label={`删除搜索历史：${value}`} title={`删除“${value}”`}><span aria-hidden="true">×</span></button></li>)}</ul>}
      {!history.busy && !history.error && !history.keywords.length && <p className="history-note">提交搜索后会保留最近 20 条记录。</p>}
    </section>
    {query ? <section ref={results} aria-label="搜索结果" aria-busy={state.busy}>
      <p className="result-caption">“{query}”{!state.busy && !state.error ? state.totalKnown !== false && Number.isSafeInteger(state.total) ? ` · 共 ${state.total} 个结果` : ` · 本页 ${state.items.length} 个结果` : ''}</p>
      {!state.busy && !state.error && state.notice && <p className="result-caption" role="status">{state.notice}</p>}
      <Status busy={state.busy} error={state.error} preserve={!!state.items.length} errorTitle={state.errorCode === 'SEARCH_EXPIRED' ? '搜索已过期' : undefined} retryLabel={state.errorCode === 'SEARCH_EXPIRED' ? '重新搜索' : undefined} onRetry={() => state.errorCode === 'SEARCH_EXPIRED' ? runSearch(query) : loadPage(state.requestedPage || page, (state.requestedPage || page) === 1)} empty={!state.items.length && { title: visiblePage > 1 ? '这一页没有更多结果' : '没有找到相关短剧', text: visiblePage > 1 ? '可以返回上一页，或搜索其他关键词。' : '可以缩短名称，或换一个关键词。' }}><PosterGrid items={state.items} onOpen={onOpen} onPlay={onPlay} /></Status>
      <div className="pagination search-pagination" aria-label="搜索结果分页">
        <button type="button" className="button" disabled={state.busy || visiblePage <= 1} onClick={() => loadPage(visiblePage - 1)}>上一页</button>
        <span className="search-page-status" aria-live="polite">第 {visiblePage} 页{state.totalPages ? ` / ${state.totalPages}` : ''}{state.busy ? ' · 读取中' : state.error && state.requestedPage !== visiblePage ? ` · 第 ${state.requestedPage} 页未加载` : ''}</span>
        <button type="button" className="button" disabled={state.busy || !!state.error || !state.hasMore} onClick={() => loadPage(visiblePage + 1)}>下一页</button>
      </div>
    </section> : <Status empty={{ title: '找一部想看的短剧', text: '搜索结果会显示在这里。' }} />}
  </>;
}

function Library({ library, error, busy, onRetry, onOpen, onPlay, onAccount, onReservations, onLibrary, notify, startView }) {
  const [selectedView, setView] = useState(startView || null);
  const view = selectedView ?? 'favorites';
  const [historyView, setHistoryView] = useState('all');
  const [keyword, setKeyword] = useState('');
  const [genre, setGenre] = useState('');
  const [confirmClear, setConfirmClear] = useState(false);
  const [historyBusy, setHistoryBusy] = useState(false);
  const [edit, setEdit] = useState(null);
  const currentOwner = useRef(library.owner);
  currentOwner.current = library.owner;
  const items = library[view] || [];
  const availableIds = new Set(items.map(row => row.seriesId));
  const selection = edit?.owner === library.owner && edit?.view === view ? edit.ids.filter(id => availableIds.has(id)) : null;
  const toggleSelection = item => {
    if (!historyBusy) setEdit({ ...edit, ids: selection.includes(item.seriesId)
      ? selection.filter(id => id !== item.seriesId) : [...selection, item.seriesId] });
  };
  // 观看记录删除：以设备返回的最新库视图整体替换，失败仅提示不动列表。
  const applyHistoryResult = result => {
    if (!result) return;
    onLibrary({ favorites: result.favorites || [], history: result.history || [], projection: result.projection || null, owner: result.owner });
  };
  const removeRow = async item => {
    if (historyBusy || typeof library.owner !== 'string') return;
    const owner = library.owner;
    setHistoryBusy(true);
    try {
      const result = await nativeCall('removeLibraryRows', { owner, list: view, seriesIds: item ? [item.seriesId] : selection });
      if (currentOwner.current === owner && result?.owner === owner) {
        applyHistoryResult(result);
        if (!item) setEdit(null);
      }
    }
    catch (cause) { notify(`删除未成功：${errorText(cause)}`); }
    finally { setHistoryBusy(false); }
  };
  const clearAll = async () => {
    setHistoryBusy(true);
    try { applyHistoryResult(await nativeCall('clearHistory')); setConfirmClear(false); }
    catch (cause) { notify(`清空未成功：${errorText(cause)}`); }
    finally { setHistoryBusy(false); }
  };
  // Completed means the last episode played near its end; hints only inform, never hide.
  const rows = useMemo(() => {
    const { decorate } = withHistoryHints(library.history || []);
    return (library.history || []).map(decorate);
  }, [library.history]);
  const query = keyword.trim();
  const genres = new Set(items.map(libraryGenre));
  const activeGenre = genres.has(genre) ? genre : '';
  const shown = (view === 'history' ? filterHistory(rows, historyView) : items)
    .filter(row => matchesPersonalTitle(row.title, query) && (!activeGenre || libraryGenre(row) === activeGenre));
  const visibleIds = shown.map(row => row.seriesId);
  const allSelected = visibleIds.length > 0 && visibleIds.every(id => selection?.includes(id));
  const selectVisible = () => setEdit({ ...edit, ids: allSelected
    ? selection.filter(id => !visibleIds.includes(id)) : [...new Set([...selection, ...visibleIds])] });
  const completedCount = useMemo(() => (library.history || []).filter(row => completedEpisode(row)).length, [library.history]);
  return <>
    <header className="page-heading heading-actions"><h1>追剧与记录</h1><div className="heading-buttons">{view === 'history' && !!(library.history || []).length && <button type="button" className="button" disabled={historyBusy || !!selection} onClick={() => setConfirmClear(true)}>清空记录</button>}<button type="button" className="button" onClick={onAccount}>账号</button></div></header>
    <div className="section-tabs" role="group" aria-label="我的内容"><button aria-pressed={view === 'favorites'} onClick={() => { setView('favorites'); setGenre(''); setEdit(null); setConfirmClear(false); }}><Heart />追剧 ({library.favorites.length})</button><button aria-pressed={view === 'history'} onClick={() => { setView('history'); setGenre(''); setEdit(null); setConfirmClear(false); }}><Clock />观看历史 ({library.history.length})</button></div>
    {onReservations && <button className="button reservation-entry" type="button" onClick={onReservations}>我的预约<ChevronRight size={16} /></button>}
    {onPlay && (selection || items.length > 0) && <div className="section-tabs" role="group" aria-label="管理当前列表">
      <button type="button" aria-pressed={!!selection} disabled={busy || historyBusy || confirmClear || typeof library.owner !== 'string'}
        onClick={() => setEdit(selection ? null : { owner: library.owner, view, ids: [] })}>{selection ? '完成' : '管理'}</button>
      {selection && <><button type="button" disabled={historyBusy || !visibleIds.length} onClick={selectVisible}>{allSelected ? '取消全选' : '全选当前结果'}</button>
        <button type="button" className="download-destructive" disabled={historyBusy || !selection.length} onClick={() => removeRow(null)}>
          {view === 'favorites' ? '取消追剧' : '删除记录'} ({selection.length})</button></>}
    </div>}
    {selection && view === 'history' && library.owner !== 'guest' && <p className="account-note">删除本机记录。账号同步后，云端记录可能再次出现。</p>}
    {view === 'history' && <div className="section-tabs" role="group" aria-label="观看状态">
      <button aria-pressed={historyView === 'all'} onClick={() => setHistoryView('all')}>全部 ({(library.history || []).length})</button>
      <button aria-pressed={historyView === 'watching'} onClick={() => setHistoryView('watching')}>未看完 ({(library.history || []).length - completedCount})</button>
      <button aria-pressed={historyView === 'completed'} onClick={() => setHistoryView('completed')}>已看完 ({completedCount})</button>
    </div>}
    {onPlay && (!!items.length || keyword) && <div className="library-search search-controls">
      <label className="visually-hidden" htmlFor="library-keyword">搜索当前列表</label>
      <input id="library-keyword" type="text" placeholder="搜索当前列表" value={keyword} onChange={event => setKeyword(event.target.value)} />
      {keyword && <button className="button" type="button" onClick={() => setKeyword('')}>清除</button>}
    </div>}
    {onPlay && ([...genres].some(value => value !== '未分类')) && <div className="section-tabs" role="group" aria-label="按剧种筛选">
      <button type="button" aria-pressed={!activeGenre} onClick={() => setGenre('')}>全部剧种</button>
      {LIBRARY_GENRES.filter(value => genres.has(value)).map(value => <button type="button" key={value}
        aria-pressed={activeGenre === value} onClick={() => setGenre(value)}>{value}</button>)}
    </div>}
    {(query || activeGenre) && !shown.length && !busy && !error && <p className="result-caption" role="status">当前列表没有匹配的短剧。</p>}
    {library.projection?.[view === 'favorites' ? 'favoritesHasMore' : 'historyHasMore'] && <p className="account-note" role="status">当前展示最近 {items.length} 项；完整记录已保存在账号库，较早剧集的原生播放进度仍保留。</p>}
    {view === 'history' && confirmClear && <div className="search-history-confirm" role="group" aria-label="确认清空观看记录"><p>清空这台设备上的全部观看记录？</p><div><button className="button" type="button" disabled={historyBusy} onClick={clearAll}>{historyBusy ? '正在更新…' : '确认清空'}</button><button className="button" type="button" disabled={historyBusy} onClick={() => setConfirmClear(false)}>取消</button></div></div>}
    <Status busy={busy} error={error} preserve={!!shown.length} onRetry={onRetry} empty={!query && !activeGenre && !shown.length && { title: view === 'favorites' ? '还没有追剧' : historyView === 'completed' ? '还没有看完的短剧' : historyView === 'watching' ? '没有正在观看的短剧' : '还没有观看记录', text: view === 'favorites' ? '打开短剧详情，点击「加入追剧」。' : '播放短剧后，进度会自动记录。' }}><PosterGrid items={shown} onOpen={onOpen} onPlay={onPlay} history={view === 'history'} onDelete={view === 'history' && !selection ? removeRow : undefined} selection={selection} onSelect={selection ? toggleSelection : undefined} /></Status>
  </>;
}

function Downloads({ notify, onBack }) {
  const [state, setState] = useState({ busy: true, items: [], merged: [] });
  const [opening, setOpening] = useState(null);
  const [keyword, setKeyword] = useState('');
  const [confirm, setConfirm] = useState(null);
  const [deleting, setDeleting] = useState(null);
  const [deleteError, setDeleteError] = useState('');
  const alive = useRef(false);
  const fetching = useRef(false);
  const loaded = useRef(false);
  const queuedRefresh = useRef(false);
  const readEpoch = useRef(0);
  const operation = useRef(null);
  const deletedIds = useRef(new Set());
  const deletedMergedIds = useRef(new Set());
  const list = useRef(null);
  const refreshButton = useRef(null);
  const cancelButton = useRef(null);
  const restoreIndex = useRef(null);

  // Keep one list RPC across refreshes/mutations. Invalidating an old read does
  // not launch a replacement until that read settles, even after deletion.
  const refresh = useCallback(async function refresh(force = false) {
    if (!alive.current || document.visibilityState === 'hidden' || operation.current) return;
    if (fetching.current) { if (force) queuedRefresh.current = true; return; }
    fetching.current = true;
    const epoch = ++readEpoch.current;
    setState(previous => ({ ...previous, busy: true, error: '' }));
    try {
      const [result, merged] = await Promise.all([nativeCall('getDownloads'), nativeCall('getMergedVideos').catch(() => [])]);
      if (alive.current && epoch === readEpoch.current) {
        setState({ busy: false, items: (Array.isArray(result) ? result : []).filter(item => !deletedIds.current.has(item.id)), merged: (Array.isArray(merged) ? merged : []).filter(entry => !deletedMergedIds.current.has(entry.id)) });
        loaded.current = true;
      }
    } catch (error) {
      if (alive.current && epoch === readEpoch.current) setState(previous => ({ ...previous, busy: false, error: errorText(error) }));
    } finally {
      fetching.current = false;
      if (alive.current && queuedRefresh.current) { queuedRefresh.current = false; refresh(true); }
    }
  }, []);
  useEffect(() => {
    alive.current = true;
    refresh();
    const interval = setInterval(() => { if (loaded.current) refresh(); }, 2500);
    const onVisible = () => { if (document.visibilityState !== 'hidden') refresh(); };
    const onResume = () => refresh();
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('androidresume', onResume);
    return () => {
      alive.current = false; readEpoch.current++; queuedRefresh.current = false;
      clearInterval(interval); document.removeEventListener('visibilitychange', onVisible); window.removeEventListener('androidresume', onResume);
    };
  }, [refresh]);

  const cancelConfirmation = useCallback(() => {
    if (operation.current?.kind !== 'confirm') return;
    operation.current = null; setConfirm(null); setDeleteError('');
    refresh(true);
  }, [refresh]);
  useEffect(() => {
    const back = event => {
      const kind = operation.current?.kind;
      if (['confirm', 'delete'].includes(kind)) { event.preventDefault(); cancelConfirmation(); return; }
      if (kind === 'group-delete') event.preventDefault();
    };
    window.addEventListener('androiddownloadback', back);
    return () => window.removeEventListener('androiddownloadback', back);
  }, [cancelConfirmation]);
  useEffect(() => {
    if (confirm) { if (deleting === null) cancelButton.current?.focus(); return; }
    if (restoreIndex.current === null || opening !== null || deleting !== null) return;
    const buttons = list.current?.querySelectorAll('.download-delete') || [];
    const target = buttons[Math.min(restoreIndex.current, buttons.length - 1)] || (!state.busy && refreshButton.current);
    if (target && !target.disabled) { target.focus(); restoreIndex.current = null; }
  }, [confirm, deleting, opening, state.items, state.busy]);

  const askDelete = (item, index) => {
    if (operation.current) return;
    operation.current = { kind: 'confirm', key: String(item.id) };
    readEpoch.current++; restoreIndex.current = index;
    setState(previous => ({ ...previous, busy: false }));
    setDeleteError(''); setConfirm({ kind: 'episode', key: String(item.id), ...item });
  };
  const askDeleteMerged = (entry, group) => {
    if (operation.current) return;
    operation.current = { kind: 'confirm', key: `m${entry.id}` };
    readEpoch.current++;
    setState(previous => ({ ...previous, busy: false }));
    setDeleteError(''); setConfirm({ kind: 'merged', key: `m${entry.id}`, groupTitle: group.title, ...entry });
  };
  const askDeleteGroup = (group, mergedCount) => {
    if (operation.current) return;
    operation.current = { kind: 'confirm', key: `g${group.seriesId}` };
    readEpoch.current++;
    setState(previous => ({ ...previous, busy: false }));
    setDeleteError('');
    setConfirm({ kind: 'group', key: `g${group.seriesId}`, seriesId: group.seriesId, title: group.title, count: group.items.length, mergedCount, active: group.items.some(activeDownload) });
  };
  const remove = async () => {
    const selected = operation.current;
    if (selected?.kind !== 'confirm' || !confirm || selected.key !== confirm.key) return;
    if (confirm.kind === 'group') { await removeGroup(); return; }
    const deletingMerged = confirm.kind === 'merged';
    const id = confirm.id;
    operation.current = { kind: 'delete', key: selected.key };
    readEpoch.current++; setDeleting(deletingMerged ? `m${id}` : id); setDeleteError('');
    try {
      const result = deletingMerged
        ? await nativeCall('deleteMergedVideo', { id, confirmed: true })
        : await nativeCall('deleteDownload', { id, confirmed: true });
      if (!alive.current) return;
      if (result?.deleted !== true || result.id !== id) throw new Error('删除结果未确认，请重试。');
      if (deletingMerged) {
        deletedMergedIds.current.add(id);
        setState(previous => ({ ...previous, busy: false, merged: previous.merged.filter(entry => entry.id !== id) }));
      } else {
        deletedIds.current.add(id);
        setState(previous => ({ ...previous, busy: false, items: previous.items.filter(item => item.id !== id) }));
      }
      setConfirm(null); operation.current = null;
      refresh(true);
    } catch (error) {
      if (alive.current) { operation.current = { kind: 'confirm', key: selected.key }; setDeleteError(errorText(error)); }
    } finally {
      if (alive.current) setDeleting(null);
    }
  };
  const removeGroup = async () => {
    const group = confirm;
    operation.current = { kind: 'group-delete', seriesId: group.seriesId };
    readEpoch.current++; setDeleting(group.key); setDeleteError('');
    try {
      for (const item of state.items) {
        if ((item.seriesId || `single-${item.id}`) !== group.seriesId) continue;
        const result = await nativeCall('deleteDownload', { id: item.id, confirmed: true });
        if (result?.deleted !== true || result.id !== item.id) throw new Error('删除结果未确认，请重试。');
        deletedIds.current.add(item.id);
      }
      for (const entry of state.merged) {
        if (entry.seriesId !== group.seriesId) continue;
        const result = await nativeCall('deleteMergedVideo', { id: entry.id, confirmed: true });
        if (result?.deleted !== true || result.id !== entry.id) throw new Error('删除结果未确认，请重试。');
        deletedMergedIds.current.add(entry.id);
      }
      if (!alive.current) return;
      setState(previous => ({ ...previous, busy: false,
        items: previous.items.filter(item => (item.seriesId || `single-${item.id}`) !== group.seriesId),
        merged: previous.merged.filter(entry => entry.seriesId !== group.seriesId) }));
      setConfirm(null); operation.current = null;
      notify(`已删除整部《${group.title}》`);
      refresh(true);
    } catch (error) {
      if (alive.current) {
        setState(previous => ({ ...previous, busy: false,
          items: previous.items.filter(item => !deletedIds.current.has(item.id)),
          merged: previous.merged.filter(entry => !deletedMergedIds.current.has(entry.id)) }));
        operation.current = { kind: 'confirm', key: group.key };
        setDeleteError(errorText(error));
      }
    } finally {
      if (alive.current) setDeleting(null);
    }
  };
  const open = async id => {
    if (operation.current) return;
    operation.current = { kind: 'open', id }; setOpening(id);
    try { await nativeCall('playDownload', { id, ...getPlaybackPreferences() }); }
    catch (error) { if (alive.current) notify(errorText(error)); }
    finally { if (alive.current) { operation.current = null; setOpening(null); } }
  };
  const openMerged = async id => {
    if (operation.current) return;
    operation.current = { kind: 'open', id: `m${id}` }; setOpening(`m${id}`);
    try { await nativeCall('playMergedVideo', { id, ...getPlaybackPreferences() }); }
    catch (error) { if (alive.current) notify(errorText(error)); }
    finally { if (alive.current) { operation.current = null; setOpening(null); } }
  };
  const statuses = { pending: '等待下载', running: '正在下载', paused: '已暂停', success: '下载完成', failed: '下载失败' };
  const activeDownload = item => ['pending', 'running', 'paused'].includes(item.status);
  const changeDownload = async item => {
    if (operation.current) return;
    const action = ['pending', 'running'].includes(item.status) ? 'pause' : 'resume';
    operation.current = { kind: action, id: item.id }; setOpening(item.id);
    try { await nativeCall('controlDownload', { id: item.id, action }); }
    catch (error) { if (alive.current) notify(errorText(error)); }
    finally {
      operation.current = null;
      if (alive.current) { setOpening(null); refresh(true); }
    }
  };
  const locked = !!confirm || deleting !== null || opening !== null;
  // Same-series merge: every completed episode of one series, offered per group.
  const [merging, setMerging] = useState('');
  const groups = {};
  for (const item of state.items) {
    if (item.status !== 'success' || !item.seriesId) continue;
    const group = groups[item.seriesId] || (groups[item.seriesId] = { seriesId: item.seriesId, title: item.title || '短剧', count: 0 });
    group.count++;
  }
  const mergeable = Object.values(groups).filter(group => group.count >= 2);
  // Group every download row under its series header, video-app style.
  const [openGroups, setOpenGroups] = useState(null);
  const seriesGroups = [];
  const bySeries = new Map();
  state.items.forEach(item => {
    const key = item.seriesId || `single-${item.id}`;
    let group = bySeries.get(key);
    if (!group) { group = { seriesId: key, title: item.title || '短剧', items: [], done: 0, bytes: 0 }; bySeries.set(key, group); seriesGroups.push(group); }
    group.items.push(item);
    if (item.status === 'success') group.done++;
    group.bytes += item.downloadedBytes || 0;
  });
  // A merged video outlives the episodes it was built from: keep its group visible.
  (state.merged || []).forEach(entry => {
    if (!entry.seriesId || bySeries.has(entry.seriesId)) return;
    const group = { seriesId: entry.seriesId, title: entry.title || '短剧', items: [], done: 0, bytes: 0 };
    bySeries.set(entry.seriesId, group); seriesGroups.push(group);
  });
  const query = keyword.trim();
  const visibleGroups = seriesGroups.filter(group => matchesPersonalTitle(group.title, query));
  const groupOpen = group => openGroups === null ? !!query || seriesGroups.length <= 1 || group === seriesGroups[0] : openGroups.has(group.seriesId);
  const search = value => { setKeyword(value); setOpenGroups(null); };
  const toggleGroup = group => {
    setOpenGroups(previous => {
      const base = previous === null ? new Set(seriesGroups.filter(entry => groupOpen(entry)).map(entry => entry.seriesId)) : new Set(previous);
      if (base.has(group.seriesId)) base.delete(group.seriesId); else base.add(group.seriesId);
      return base;
    });
  };
  const merge = async group => {
    if (merging) return;
    setMerging(group.seriesId);
    try {
      const result = await nativeCall('mergeDownloads', { seriesId: group.seriesId }, 600000);
      if (alive.current) notify(`已合并 ${result.episodes} 集 · 合并版已加入本剧分组，可直接播放`);
      refresh(true);
    } catch (error) { if (alive.current) notify(errorText(error)); }
    finally { if (alive.current) setMerging(''); }
  };
  const mergedOf = seriesId => (state.merged || []).filter(entry => entry.seriesId === seriesId);
  return <>
    {onBack && <button className="back-button" onClick={onBack}><ChevronRight size={20} />返回我的</button>}
    <header className="page-heading heading-actions"><div><h1>离线下载</h1><p>系统下载任务与设备上的离线视频。</p></div><button ref={refreshButton} className="button" onClick={() => refresh(true)} disabled={state.busy || locked} aria-label="刷新下载列表"><RefreshCw /><span>刷新</span></button></header>
    {(seriesGroups.length > 0 || keyword) && <div className="library-search search-controls">
      <label className="visually-hidden" htmlFor="download-keyword">搜索已下载的剧</label>
      <input id="download-keyword" type="search" placeholder="搜索已下载的剧" value={keyword} disabled={locked}
        onChange={event => search(event.target.value)} />
      {keyword && <button type="button" className="button" disabled={locked} onClick={() => search('')}>清除</button>}
    </div>}
    {confirm && <div className="download-confirm" role="group" aria-label="确认删除下载">
      {confirm.kind === 'episode' && <>
        <h2>{activeDownload(confirm) ? '取消并删除这个下载？' : '删除这个下载？'}</h2>
        <p>{confirm.title || '短剧'} · 第 {confirm.index} 集</p>
        <p>{activeDownload(confirm) ? '将取消下载，并删除本机视频文件和下载记录。' : '将删除本机视频文件和下载记录。'}收藏和观看历史会保留。</p>
      </>}
      {confirm.kind === 'merged' && <>
        <h2>删除这个合并版视频？</h2>
        <p>{confirm.groupTitle || confirm.title || '短剧'} · 合并版 · {confirm.episodes} 集</p>
        <p>将删除合并后的完整视频文件和记录，各单集下载不受影响。收藏和观看历史会保留。</p>
      </>}
      {confirm.kind === 'group' && <>
        <h2>{confirm.active ? '取消并删除整部下载？' : '删除整部下载？'}</h2>
        <p>{confirm.title} · {confirm.count} 集{confirm.mergedCount > 0 ? ` · 合并版 × ${confirm.mergedCount}` : ''}</p>
        <p>将删除本剧全部离线视频（含未完成任务与合并版）及下载记录。收藏和观看历史会保留。</p>
      </>}
      {deleteError && <p className="download-delete-error" role="alert">{deleteError}</p>}
      <div className="download-confirm-actions"><button ref={cancelButton} type="button" className="button" onClick={cancelConfirmation} disabled={deleting !== null}>取消</button><button type="button" className="button download-destructive" onClick={remove} disabled={deleting !== null}>{deleting !== null ? '删除中…' : '确认删除'}</button></div>
    </div>}
    <Status busy={state.busy} error={state.error} preserve={!!state.items.length || !!(state.merged || []).length} onRetry={() => refresh(true)} empty={!state.items.length && !(state.merged || []).length && { title: '还没有下载任务', text: '在短剧详情中选择一集，点「下载」；或多集用「批量下载」。' }}>
      {query && !visibleGroups.length && !state.error && <p className="result-caption" role="status">没有匹配的下载。</p>}
      <div className="download-list" ref={list}>{visibleGroups.map(group => {
        const expanded = groupOpen(group);
        const doneLabel = group.done >= group.items.length ? `${group.items.length} 集` : `${group.done}/${group.items.length} 集`;
        const mergeInfo = mergeable.find(entry => entry.seriesId === group.seriesId);
        const groupMerged = mergedOf(group.seriesId);
        return <div className="download-group" key={group.seriesId}>
          <div className="download-group-header">
            <button type="button" className="download-group-toggle" onClick={() => toggleGroup(group)} disabled={locked} aria-expanded={expanded}><strong>{group.title}</strong><span className="download-group-meta">{doneLabel} · {byteText(group.bytes)}</span><span className="download-group-chev">{expanded ? '收起' : '展开'}</span></button>
            {mergeInfo && <button type="button" className="button download-group-merge" disabled={locked || merging !== ''} onClick={() => merge(mergeInfo)}>{merging === group.seriesId ? '合并中…' : '合并本剧'}</button>}
            <button type="button" className="button download-group-delete" aria-label={`删除整部 ${group.title}`} disabled={locked} onClick={() => askDeleteGroup(group, groupMerged.length)}>删除整部</button>
          </div>
          {expanded && group.items.map(item => {
            const percent = item.totalBytes > 0 ? Math.min(100, Math.max(0, Math.round(item.downloadedBytes / item.totalBytes * 100))) : null;
            return <article className="download-row" key={item.id}><div className="download-icon"><Download size={24} /></div><div className="download-info"><h2>第 {item.index} 集</h2><p className={item.status === 'failed' ? 'text-error' : ''}>{statuses[item.status] || item.status}{percent !== null && item.status !== 'success' ? ` · ${percent}%` : ''} · {byteText(item.downloadedBytes)}{item.totalBytes > 0 ? ` / ${byteText(item.totalBytes)}` : ''}</p>{item.status === 'running' && <progress value={percent ?? undefined} max="100" aria-label={`${group.title}第 ${item.index} 集下载进度`} />}{item.reason && item.status !== 'success' ? <p className="download-reason">{item.reason}</p> : null}</div><div className="download-actions">{item.canControl && ['pending', 'running', 'paused', 'failed'].includes(item.status) &&
              <button type="button" className="button" onClick={() => changeDownload(item)} disabled={locked}>
                {item.status === 'failed' ? '重试下载' : item.status === 'paused' ? '继续下载' : '暂停下载'}
              </button>}{item.status === 'success' && <button type="button" className="button" onClick={() => open(item.id)} disabled={locked}><Play />{opening === item.id ? '打开中…' : '播放'}</button>}<button type="button" className="button download-delete" aria-label={`${activeDownload(item) ? '取消并删除' : '删除'} ${group.title} 第 ${item.index} 集`} onClick={() => askDelete(item, group.items.indexOf(item))} disabled={locked}>{activeDownload(item) ? '取消并删除' : '删除'}</button></div></article>;
          })}
          {expanded && groupMerged.map(entry => <article className="download-row merged-row" key={`m${entry.id}`}>
            <div className="download-icon"><Film size={24} /></div>
            <div className="download-info"><h2>合并版 · {entry.episodes} 集</h2><p className={entry.status === 'missing' ? 'text-error' : ''}>{entry.status === 'missing' ? '文件缺失 · 请重新合并' : `下载完成 · ${byteText(entry.bytes)}`}</p></div>
            <div className="download-actions">{entry.status === 'success' && <button type="button" className="button" onClick={() => openMerged(entry.id)} disabled={locked}><Play />{opening === `m${entry.id}` ? '打开中…' : '播放'}</button>}<button type="button" className="button download-delete" aria-label={`删除 ${group.title} 合并版`} onClick={() => askDeleteMerged(entry, group)} disabled={locked}>删除</button></div>
          </article>)}
        </div>;
      })}</div>
    </Status>
  </>;
}

function AutoplaySetting({ enabled, onChange, disabled }) {
  return <div className="playback-setting">
    <div><h2>自动连播</h2><p>自动播放本季下一集。</p></div>
    <button className="setting-switch" type="button" role="switch" aria-checked={enabled}
      aria-label="自动连播" disabled={disabled} onClick={onChange}>{enabled ? '开启' : '关闭'}</button>
  </div>;
}

function About({ info, notify, accountFocus, announcementsRef, juguoSettings, onDownloads, onReservations, onHistory, appearance, setAppearance, nativePhone, phoneOrder, changePhoneOrder }) {
  const [cache, setCache] = useState({ busy: true });
  const [clearing, setClearing] = useState(false);
  const [autoplay, setAutoplay] = useState(() => getPlaybackPreferences().autoplay);
  const mounted = useRef(true);
  const refreshCache = useCallback(async () => {
    try { const result = await nativeCall('getPlaybackCache'); if (mounted.current) setCache({ ...result, busy: false }); }
    catch (error) { if (mounted.current) setCache((previous) => ({ ...previous, busy: false, error: errorText(error) })); }
  }, []);
  useEffect(() => { mounted.current = true; refreshCache(); window.addEventListener('androidresume', refreshCache); return () => { mounted.current = false; window.removeEventListener('androidresume', refreshCache); }; }, [refreshCache]);
  const clearCache = async () => {
    setClearing(true);
    try { const result = await nativeCall('clearPlaybackCache'); if (mounted.current) { notify(`已清理 ${result.removed || 0} 个播放缓存 · ${byteText(result.bytes)}`); await refreshCache(); } }
    catch (error) { if (mounted.current) setCache((previous) => ({ ...previous, error: errorText(error) })); }
    finally { if (mounted.current) setClearing(false); }
  };
  const [resettingIdentity, setResettingIdentity] = useState(false);
  const resetIdentity = async () => {
    setResettingIdentity(true);
    try {
      const result = await nativeCall('resetPlaybackIdentity');
      if (mounted.current) notify(result?.discarded ? '播放身份已重置，下次播放将注册全新匿名身份。' : '本机没有已保存的播放身份，下次播放将注册全新匿名身份。');
    }
    catch (error) { if (mounted.current) notify(errorText(error)); }
    finally { if (mounted.current) setResettingIdentity(false); }
  };
  const external = async (url) => { try { await nativeCall('openExternal', { url }); } catch (error) { notify(errorText(error)); } };
  return <>
    <header className="page-heading heading-actions">
      <h1>{onDownloads ? '我的' : '关于红果短剧'}</h1>
    </header>
    {nativePhone && <SettingsSearch />}
    {onDownloads && <nav className="profile-shortcuts" aria-label="我的常用入口">
      <button className="button" onClick={onHistory}><Clock />浏览历史</button>
      {onReservations && <button className="button" onClick={onReservations}><Bookmark />预约与追更</button>}
      <button className="button" onClick={onDownloads}><Download />离线下载</button>
    </nav>}
    <UpdatePanel />
    {!info.isTv && <section className="about-section appearance-settings" id="settings-appearance">
      <h2>外观</h2>
      <div className="section-tabs" role="group" aria-label="外观模式">
        {Object.entries(APPEARANCE).map(([mode, label]) => <button key={mode} aria-pressed={appearance === mode}
          onClick={() => setAppearance(mode)}>{label}</button>)}
      </div>
    </section>}
    {!info.isTv && <section className="about-section playback-settings" aria-label="播放设置" id="settings-autoplay">
      <AutoplaySetting enabled={autoplay} onChange={() => setAutoplay(setPlaybackPreference('autoplay', !autoplay).autoplay)} />
    </section>}
    {nativePhone && <PlaybackCutsSettings notify={notify} />}
    {nativePhone && <PhoneNavigationSettings order={phoneOrder} change={changePhoneOrder} />}
    <AccountPanel isTv={!!info.isTv} focusRequest={accountFocus} />
    <AnnouncementSettings announcementsRef={announcementsRef} notify={notify} />
    {juguoSettings && <JuguoSettings config={juguoSettings} />}
    <section className="about-section"><h2>应用信息</h2><dl><div><dt>版本</dt><dd>{info.version || '读取中'}</dd></div><div><dt>设备</dt><dd>{info.isTv ? 'Android TV' : 'Android 手机 / 平板'}</dd></div></dl></section>
    <section className="about-section" id="settings-cache"><h2>播放缓存</h2><p className="cache-status" role="status">{cache.busy ? '正在读取缓存…' : typeof cache.files === 'number' ? `${cache.files} 个文件 · ${byteText(cache.bytes)}` : '缓存状态暂未读取'}</p><div className="about-links"><button className="button" disabled={cache.busy || clearing} onClick={clearCache}>{clearing ? '清理中…' : '清理播放缓存'}</button>{cache.error && <p className="text-error" role="alert">{cache.error}</p>}</div></section>
    <section className="about-section"><h2>播放身份</h2><p className="cache-note">播放持续失败时重置取源身份，观看记录与下载不受影响。</p><div className="about-links"><button className="button" disabled={resettingIdentity} onClick={resetIdentity}>{resettingIdentity ? '重置中…' : '重置播放身份'}</button></div></section>
    <section className="about-section"><h2>开源与许可</h2><div className="about-links"><button className="button" onClick={() => external('https://github.com/jackotom/hongguo-drama')}><ExternalLink />上游项目</button><button className="button" onClick={() => external('https://www.gnu.org/licenses/gpl-3.0.html')}><ExternalLink />GPL-3.0 许可</button></div><details className="license-details"><summary tabIndex={0}>许可全文</summary><pre className="license-text" tabIndex={0} aria-label="GPL-3.0 许可全文，可滚动阅读">{gplLicense}</pre></details></section>
  </>;
}

/** Own the family directory outside the keyed detail, never merge season queues. */
function SeasonDetails({ seed, initialVid, resumeIntent, ...props }) {
  // Only the entry's own detail may correct the family basis. Browsing another
  // season/edition must not silently switch the directory to a different family.
  const [familySeed, setFamilySeed] = useState(seed);
  const familySeedRef = useRef(familySeed);
  familySeedRef.current = familySeed;
  const [selection, setSelection] = useState({ seed, initialVid, resumeIntent, epoch: 0 });
  const [directory, setDirectory] = useState(() => {
    const empty = { items: [], page: 0, busy: false, searched: false, hasMore: false, error: '', errorCode: '', notice: '' };
    try { return { ...empty, items: seasonCandidates(seed, []) }; }
    catch (_) { return { ...empty, searched: true, error: '当前标题暂不适合查找分季，可在搜索页继续查找。' }; }
  });
  const [locked, setLocked] = useState(false);
  const mounted = useRef(true);
  const selectionEpoch = useRef(0);
  const lookupEpoch = useRef(0);
  const seasonAbort = useRef(null);
  const fetching = useRef(false);
  const autoRetry = useRef(-1);
  const directoryRef = useRef(directory);
  const currentSelection = useRef(selection);
  const selectionGuard = useRef(null);
  const selector = useRef(null);
  const focusSelection = useRef(false);
  const [focusedSeasonId, setFocusedSeasonId] = useState(seed.seriesId);
  directoryRef.current = directory;
  currentSelection.current = selection;
  const loadSeasons = useCallback(async (page = 1, isRetry = false) => {
    if (fetching.current) return;
    const generation = ++lookupEpoch.current;
    const controller = new AbortController(); seasonAbort.current = controller;
    const previous = directoryRef.current;
    const focused = selector.current?.contains(document.activeElement) ? document.activeElement : null;
    fetching.current = true;
    setDirectory(value => ({ ...value, busy: true, searched: true, error: '', errorCode: '', failedPage: page }));
    try {
      const result = await seasonLookup.load(familySeed, { page, previous: page > 1 ? previous.items : [], signal: controller.signal });
      if (!mounted.current || generation !== lookupEpoch.current) return;
      const selectedSeed = currentSelection.current.seed;
      let items = result.items;
      if (items.some(candidate => sameSeries(candidate, selectedSeed) && candidate.title !== selectedSeed.title)) {
        const confirmed = seasonCandidates(selectedSeed, [])[0];
        items = items.map(candidate => sameSeries(candidate, selectedSeed) ? { ...candidate, ...confirmed, seasonLabel: candidate.official ? candidate.seasonLabel : confirmed.seasonLabel, seasonNumber: candidate.official ? candidate.seasonNumber : confirmed.seasonNumber } : candidate);
      }
      // A later page can insert lower ordinals before the 40-row cap. Keep
      // both the entry season and the user's current season reachable.
      if (!items.some(candidate => sameSeries(candidate, selectedSeed))) {
        items = [...items];
        if (items.length >= 40) {
          let remove = items.length - 1;
          while (remove >= 0 && sameSeries(items[remove], familySeed)) remove--;
          if (remove >= 0) items.splice(remove, 1);
        }
        items.push(seasonCandidates(selectedSeed, [])[0]);
        items.sort((a, b) => (a.seasonNumber ?? 0) - (b.seasonNumber ?? 0) || a.seriesId.localeCompare(b.seriesId));
      }
      setDirectory({ ...result, items, busy: false, searched: true, error: '', errorCode: '', failedPage: null });
    } catch (error) {
      if (!mounted.current || generation !== lookupEpoch.current) return;
      // The app-API resolution occasionally refuses the first cold request and
      // succeeds on an immediate retry, so each load silently retries once
      // before the error is allowed to reach the screen.
      if (autoRetry.current !== generation && !isRetry) {
        autoRetry.current = generation;
        setTimeout(() => { if (mounted.current && generation === lookupEpoch.current) loadSeasons(page, true); }, 900);
        return;
      }
      setDirectory(value => ({ ...value, busy: false, error: errorText(error), errorCode: error?.code || '', failedPage: page }));
    } finally {
      if (mounted.current && generation === lookupEpoch.current) {
        fetching.current = false;
        if (focused) requestAnimationFrame(() => {
          if (!mounted.current || generation !== lookupEpoch.current || (document.activeElement !== focused && document.activeElement !== document.body)) return;
          const next = focused.isConnected && !focused.disabled ? focused : selector.current?.querySelector('[data-season-action="retry"], [data-season-id][aria-selected="true"]');
          next?.focus();
        });
      }
    }
  }, [familySeed]);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    const pauseLookup = () => { if (!fetching.current) return; seasonAbort.current?.abort(); lookupEpoch.current++; fetching.current = false; setDirectory(value => ({ ...value, busy: false, error: '分季读取已暂停，返回后可重试。', failedPage: 1 })); };
    window.addEventListener('androidseriespause', pauseLookup);
    if (parseSeasonTitle(familySeed.title)?.explicit) loadSeasons();
    return () => { lookupEpoch.current++; fetching.current = false; seasonAbort.current?.abort(); window.removeEventListener('androidseriespause', pauseLookup); };
  }, [familySeed, loadSeasons]);
  useEffect(() => {
    if (!focusSelection.current) return;
    focusSelection.current = false;
    const button = selector.current?.querySelector('[data-season-id][aria-selected="true"]');
    button?.focus();
    button?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [selection.epoch]);
  useEffect(() => {
    // Newly loaded seasons can insert before the entry tab. Reveal the current
    // selection without stealing focus from search/retry or a browsing user.
    if (!directory.items.some(candidate => candidate.seriesId === focusedSeasonId)) setFocusedSeasonId(selection.seed.seriesId);
    const focused = document.activeElement;
    const tab = selector.current?.contains(focused) && focused?.matches('[role="tab"]')
      ? focused : selector.current?.querySelector('[role="tab"][aria-selected="true"]');
    const list = tab?.parentElement;
    if (tab && list) {
      const tabBox = tab.getBoundingClientRect(), listBox = list.getBoundingClientRect();
      if (tabBox.left < listBox.left + 6) list.scrollLeft -= listBox.left + 6 - tabBox.left;
      else if (tabBox.right > listBox.right - 6) list.scrollLeft += tabBox.right - listBox.right + 6;
    }
  }, [directory.items]);
  const moveSeasonFocus = event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    // Manual activation: the D-pad moves only focus; native button Enter/Space
    // activates the chosen season. Keep horizontal keys out of TV navigation.
    event.preventDefault(); event.stopPropagation();
    const tabs = [...event.currentTarget.querySelectorAll('[role="tab"]:not(:disabled)')];
    if (!tabs.length) return;
    const current = tabs.indexOf(document.activeElement);
    const index = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1
      : (Math.max(0, current) + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
    tabs[index].focus();
  };
  const chooseSeason = candidate => {
    if (locked || sameSeries(candidate, selection.seed)) return;
    if (candidate.upcoming && props.onReserveSeason) { props.onReserveSeason(candidate); return; }
    if (candidate.playable === false || candidate.upcoming) { props.notify(candidate.upcoming ? "这一季尚未上线" : "这一季暂不可播放"); return; }
    // The guard reads refs, not a possibly stale rendered disabled state. In
    // particular, invalidate an old options promise before React can remount.
    if (selectionGuard.current && !selectionGuard.current()) return;
    const epoch = ++selectionEpoch.current;
    focusSelection.current = true;
    setFocusedSeasonId(candidate.seriesId);
    setLocked(false);
    const next = { seed: candidate, initialVid: null, epoch };
    currentSelection.current = next;
    setSelection(next);
  };
  const recent = latestSeasonHistory(familySeed, props.library.history);
  const continueSeason = () => {
    if (!recent || locked || selectionGuard.current && !selectionGuard.current()) return;
    const epoch = ++selectionEpoch.current;
    const candidate = { ...recent };
    const next = { seed: candidate, initialVid: recent.vid, epoch, resumeIntent: { token: epoch, seriesId: recent.seriesId, vid: recent.vid } };
    currentSelection.current = next; focusSelection.current = true; setFocusedSeasonId(candidate.seriesId); setLocked(false);
    setDirectory(value => {
      if (value.items.some(item => sameSeries(item, candidate))) return value;
      const items = value.items.length < 40 ? [...value.items] : value.items.filter(item => !sameSeries(item, seed)).slice(0, 38).concat(value.items.find(item => sameSeries(item, seed)) || []);
      try { items.push(seasonCandidates(candidate, [])[0]); } catch (_) { /* Legacy history can still open its exact detail. */ }
      return { ...value, items };
    });
    setSelection(next);
  };
  const isSeasonCurrent = () => mounted.current && selectionEpoch.current === selection.epoch;
  const onSeasonLock = value => { if (isSeasonCurrent()) setLocked(value); };
  const onDetailResolved = item => {
    const current = currentSelection.current;
    if (!isSeasonCurrent() || current.epoch !== selection.epoch || !sameSeries(item, current.seed)) return;
    let confirmed;
    try { confirmed = seasonCandidates(item, [])[0]; } catch (_) { return; }
    if (confirmed.title !== current.seed.title) {
      // Same key/epoch: publishing metadata must not remount Detail, reset its
      // remembered episode, or turn an ordinary directory update into playback.
      const next = { ...current, seed: { ...current.seed, ...confirmed } };
      currentSelection.current = next; setSelection(next);
    }
    const correctEntry = sameSeries(confirmed, familySeedRef.current) && confirmed.title !== familySeedRef.current.title;
    if (correctEntry) {
      // Invalidate synchronously, before React's effect cleanup, so an old
      // unmarked/abbreviated-title search cannot publish its filtered results.
      lookupEpoch.current++; fetching.current = false; seasonAbort.current?.abort();
      familySeedRef.current = confirmed; setFamilySeed(confirmed);
      setDirectory(value => ({ ...value, items: value.matching === "official" ? value.items.map(row => sameSeries(row, confirmed) ? { ...row, title: confirmed.title } : row) : seasonCandidates(confirmed, value.items), page: 0, busy: false, searched: false, hasMore: false, error: '', errorCode: '', notice: '', failedPage: null }));
    } else {
      setDirectory(value => value.items.some(candidate => sameSeries(candidate, confirmed) && candidate.title !== confirmed.title)
        ? { ...value, items: value.items.map(candidate => sameSeries(candidate, confirmed) ? { ...candidate, ...confirmed, seasonLabel: candidate.official ? candidate.seasonLabel : confirmed.seasonLabel, seasonNumber: candidate.official ? candidate.seasonNumber : confirmed.seasonNumber } : candidate) } : value);
    }
  };
  const seasonCount = candidate => candidate.upcoming ? "待上线" : candidate.playable === false ? "暂不可播放" : candidate.episodeCount ? `${candidate.episodeCount} 集` : candidate.episodeLabel || '集数待读取';
  const seasonProgress = candidate => props.library.history.find(entry => sameSeries(entry, candidate));
  const seasonEditions = candidate => directory.items.filter(other => other.seasonLabel === candidate.seasonLabel);
  const tabLabel = candidate => {
    const label = candidate.seasonLabel.replace(/\s+/g, '') + (candidate.upcoming ? ' · 待上线' : candidate.playable === false ? ' · 暂不可播' : '');
    const editions = seasonEditions(candidate);
    if (editions.length < 2) return label;
    const matchingCount = editions.filter(other => seasonCount(other) === seasonCount(candidate));
    return `${label} · ${seasonCount(candidate)}${matchingCount.length > 1 ? ` · 版本 ${matchingCount.findIndex(other => sameSeries(other, candidate)) + 1}` : ''}`;
  };
  const tabDescription = candidate => {
    const progress = seasonProgress(candidate);
    return `${candidate.seasonLabel}，${candidate.title}，${seasonCount(candidate)}${progress ? `，看到第 ${progress.index} 集 · ${timeText(progress.positionMs)}` : ''}${seasonEditions(candidate).length > 1 ? `，版本 ${candidate.seriesId}` : ''}`;
  };
  const selectedSeason = directory.items.find(candidate => sameSeries(candidate, selection.seed)) || selection.seed;
  // Single-season shows nothing here — the episode grid starts right under the summary.
  const crossSeasonRecent = recent && !sameSeries(recent, selection.seed) ? recent : null;
  const seasonWanted = directory.items.length > 1 || directory.searched || directory.busy || !!directory.error || !!crossSeasonRecent;
  const seasonSelector = !seasonWanted ? null : <section ref={selector} className="season-selector" aria-label="选择季" aria-busy={directory.busy}>
    <header><h2>选择季</h2>{!directory.searched && <button type="button" className="button" data-season-action="search" disabled={locked || directory.busy} onClick={() => loadSeasons()}>查找其他季</button>}</header>
    {crossSeasonRecent && <div className="season-history" aria-label="同系列观看进度"><div><strong>上次看到 {parseSeasonTitle(recent.title)?.explicit ? `${parseSeasonTitle(recent.title).label} · ` : ''}第 {recent.index} 集 · {timeText(recent.positionMs)}</strong><p>{recent.title}</p></div><button type="button" className="button" data-season-action="resume" disabled={locked} onClick={continueSeason}>继续播放</button></div>}
    <div className="season-list" role="tablist" aria-label="分季候选" aria-orientation="horizontal" onKeyDown={moveSeasonFocus}>{directory.items.map(candidate => <button key={candidate.seriesId} id={`season-tab-${candidate.seriesId}`} type="button" role="tab" className="season-choice" data-season-id={candidate.seriesId} aria-selected={sameSeries(candidate, selection.seed)} aria-controls={`season-panel-${candidate.seriesId}`} aria-label={tabDescription(candidate)} tabIndex={!locked && candidate.seriesId === focusedSeasonId ? 0 : -1} disabled={locked} onFocus={event => { setFocusedSeasonId(candidate.seriesId); event.currentTarget.scrollIntoView({ block: 'nearest', inline: 'nearest' }); }} onClick={() => chooseSeason(candidate)}><span className="season-label">{tabLabel(candidate)}</span></button>)}</div>
    {seasonEditions(selectedSeason).length > 1 && <p className="season-version">版本 {selectedSeason.seriesId}</p>}
    {directory.items.filter(candidate => !sameSeries(candidate, selection.seed)).map(candidate => <div key={candidate.seriesId} id={`season-panel-${candidate.seriesId}`} role="tabpanel" aria-labelledby={`season-tab-${candidate.seriesId}`} hidden />)}
    {directory.matching !== 'official' && directory.searched && !directory.busy && !directory.error && <details className="season-match-note"><summary>分季匹配说明</summary><p className="season-note">{directory.notice || '按标题匹配，可能存在不同版本；切季不会自动播放。'}</p></details>}
    {directory.busy && <p className="season-status" role="status">正在查找分季…</p>}
    {directory.error && <div className="season-error" role="alert"><p>分季查找未完成：{directory.error} 当前季仍可播放。</p><button type="button" className="button" data-season-action="retry" disabled={locked || directory.busy} onClick={() => loadSeasons(directory.errorCode === 'SEARCH_EXPIRED' ? 1 : directory.failedPage || 1)}>{directory.errorCode === 'SEARCH_EXPIRED' ? '重新查找分季' : '重试查找'}</button></div>}
    {!directory.busy && !directory.error && directory.searched && directory.items.length === 1 && <p className="season-status">本页未匹配到其他季{directory.hasMore ? '，可继续查找。' : '；也可到搜索页查找不同剧名。'}</p>}
    {directory.hasMore && !directory.error && <button type="button" className="button season-more" data-season-action="more" disabled={locked || directory.busy} onClick={() => loadSeasons(directory.page + 1)}>{directory.busy ? '正在查找…' : '加载更多分季'}</button>}
  </section>;
  return <Detail key={`${selection.seed.seriesId}-${selection.epoch}`} {...props} seed={selection.seed} initialVid={selection.initialVid} resumeIntent={selection.resumeIntent} seasonSelector={seasonSelector} seasonPanel={seasonWanted && directory.items.some(candidate => sameSeries(candidate, selection.seed)) ? { id: `season-panel-${selection.seed.seriesId}`, role: 'tabpanel', 'aria-labelledby': `season-tab-${selection.seed.seriesId}` } : null} selectionGuard={selectionGuard} isSeasonCurrent={isSeasonCurrent} onSeasonLock={onSeasonLock} onDetailResolved={onDetailResolved} />;
}

function DetailCover({ url }) {
  const [src, setSrc] = useState(() => webpCover(url) || url);
  const decoded = useNativeCover(src ? '' : url);
  return <div className="detail-cover">
    {decoded ? <img src={decoded} alt="" /> : src ? <img src={src} alt="" onError={() => setSrc(src === url ? '' : url)} /> : <Film size={48} />}
  </div>;
}

function PublisherPanel({ series, onOpen }) {
  const [state, setState] = useState({});
  const [open, setOpen] = useState(false);
  const load = async () => {
    setState({ ...state, busy: true, error: '' });
    try {
      const publisher = state.publisher ?? (await nativeCall('seriesPublishers', { seriesIds: [series.seriesId] }, 20000))[series.seriesId];
      if (!publisher) { setState({ unavailable: true }); return; }
      setState({ publisher, busy: true });
      const { items } = await source.search(publisher.name, 1);
      const candidates = items.filter(item => !sameSeries(item, series)).slice(0, 20);
      const matches = candidates.length
        ? await nativeCall('seriesPublishers', { seriesIds: candidates.map(item => item.seriesId) }, 20000) : {};
      setState({ publisher, works: candidates.filter(item => matches[item.seriesId]?.id === publisher.id) });
    } catch (cause) { setState(current => ({ ...current, busy: false, error: errorText(cause) })); }
  };
  return <section className="publisher-panel">
    <button type="button" className="button" aria-expanded={open} onClick={() => {
      setOpen(!open);
      if (!open && !state.busy && !state.works && !state.unavailable) load();
    }}>{state.publisher?.name || '发布账号'}</button>
    {open && <div className="publisher-works" aria-live="polite">
      {state.busy && <p>正在查找发布账号与作品…</p>}
      {state.unavailable && <p>来源暂未提供这部剧的发布账号。</p>}
      {state.error && <p>{state.error} <button className="button" onClick={load}>重试</button></p>}
      {state.works && <><p>同账号的其他作品</p>{state.works.length
        ? <PosterGrid items={state.works} onOpen={onOpen} /> : <p>当前搜索未找到可确认归属的其他作品。</p>}</>}
    </div>}
  </section>;
}

function ReviewsPanel({ seriesId }) {
  const [state, setState] = useState(null);
  const load = async () => {
    setState({ busy: true });
    try { setState(await source.reviews(seriesId)); }
    catch (cause) { setState({ error: errorText(cause) }); }
  };
  return <details className="detail-settings reviews-panel" onToggle={event => {
    if (event.currentTarget.open && !state) load();
  }}>
    <summary>公开剧评<ChevronRight size={16} /></summary>
    <div className="reviews-content" aria-live="polite">
      {state?.busy && <p>正在读取公开剧评…</p>}
      {state?.error && <div role="alert"><p>{state.error}</p><button className="button" onClick={load}>重试剧评</button></div>}
      {state?.items && <><p>{state.total == null ? '公开预览' : `公开总数 ${state.total}`} · 显示 {state.items.length} 条</p>
        {!state.items.length && <p>暂无公开剧评。</p>}
        {state.items.map((item, index) => <article key={index}>
          {item.author && <strong>{item.author}</strong>}
          <p>{item.content}</p>
          {item.likes !== null && <small>{item.likes} 人点赞</small>}
        </article>)}
      </>}
    </div>
  </details>;
}

function Detail({ seed, initialVid, resumeIntent, library, onBack, onOpen, onLibrary, notify, isTv = false, polishUi, reservations, seasonSelector = null, seasonPanel = null, selectionGuard, isSeasonCurrent = () => true, onSeasonLock = () => {}, onDetailResolved = () => {} }) {
  const [state, setState] = useState({ busy: true });
  const [reload, setReload] = useState(0);
  const [selectedVid, setSelectedVid] = useState(initialVid || null);
  const [operation, setOperation] = useState(null);
  const [playDispatched, setPlayDispatched] = useState(false);
  const [opError, setOpError] = useState(null);
  const [resumeError, setResumeError] = useState('');
  const consumedResume = useRef(null);
  // 详情偶发失败自动重试标记：每部剧只自动重试一次，重试仍失败则自动返回。
  const detailRetried = useRef(null);
  const [favoriteBusy, setFavoriteBusy] = useState(false);
  const [favoriteError, setFavoriteError] = useState('');
  const [pointEntry, setPointEntry] = useState(null);
  const [pointError, setPointError] = useState(false), [pointBusy, setPointBusy] = useState(false);
  const favoritePending = useRef(false);
  const [preferences, setPreferences] = useState(getPlaybackPreferences);
  const [mediaOptions, setMediaOptions] = useState({ quality: 'auto', speed: 1 });
  // Batch download: one serial JS queue, page-local by design — the system download
  // queue keeps everything already enqueued, the page only drives the remaining items.
  const [batch, setBatch] = useState(null);
  const [batchPanel, setBatchPanel] = useState(false);
  const [batchStart, setBatchStart] = useState('1');
  const [batchEnd, setBatchEnd] = useState('1');
  const batchStop = useRef(false);
  const [mediaBusy, setMediaBusy] = useState(false);
  const [mediaError, setMediaError] = useState('');
  const [episodeGroup, setEpisodeGroup] = useState(0);
  const [descriptionExpanded, setDescriptionExpanded] = useState(false);
  const description = useRef(null);
  const episodeGrid = useRef(null);
  const operationError = useRef(null);
  const activeOperation = useRef(null);
  const dispatchedPlay = useRef(null);
  const mediaVersion = useRef(0);
  const libraryRef = useRef(library);
  libraryRef.current = library;
  useEffect(() => {
    if (!selectionGuard) return;
    const guard = () => {
      if (dispatchedPlay.current || activeOperation.current?.action === 'download') return false;
      activeOperation.current = null;
      return true;
    };
    selectionGuard.current = guard;
    return () => { if (selectionGuard.current === guard) selectionGuard.current = null; };
  }, [selectionGuard]);
  useEffect(() => {
    let current = true;
    const refresh = () => { const version = mediaVersion.current; return nativeCall('getPlaybackOptions').then(value => { if (current && version === mediaVersion.current && value?.quality && Number.isFinite(Number(value.speed))) setMediaOptions({ ...value, speed: Number(value.speed) }); }).catch(error => { if (current && version === mediaVersion.current) setMediaError(errorText(error)); }); };
    refresh(); window.addEventListener('androidresume', refresh);
    return () => { current = false; window.removeEventListener('androidresume', refresh); };
  }, []);
  const changeMediaOption = async (key, value) => {
    const version = ++mediaVersion.current;
    // A pending options read belongs to the old preference. Never let it open
    // an episode after a new quality/speed choice (or overwrite that choice).
    if (!dispatchedPlay.current && activeOperation.current?.action === 'play') { activeOperation.current = null; setOperation(null); }
    setMediaBusy(true); setMediaError('');
    try { const options = await nativeCall('setPlaybackOptions', { [key]: value }); if (mounted.current && version === mediaVersion.current && options?.quality && Number.isFinite(Number(options.speed))) setMediaOptions({ ...options, speed: Number(options.speed) }); }
    catch (error) { if (mounted.current && version === mediaVersion.current) setMediaError(errorText(error)); }
    finally { if (mounted.current && version === mediaVersion.current) setMediaBusy(false); }
  };
  const mounted = useRef(true);
  const syncReturnedEpisode = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; activeOperation.current = null; mediaVersion.current++; }; }, []);
  useEffect(() => { const resume = () => { syncReturnedEpisode.current = true; }; window.addEventListener('androidresume', resume); return () => window.removeEventListener('androidresume', resume); }, []);
  useEffect(() => {
    let current = true;
    setState({ busy: true }); setPointEntry(null); setPointError(false); setPointBusy(false); setFavoriteError('');
    source.detail(seed.seriesId, { nativeOnly: !isTv, refresh: reload > 0 }).then(async (resolved) => {
      if (!current || !isSeasonCurrent()) return;
      let item = { ...resolved, ...seriesSyncMetadata(seed), ...seriesSyncMetadata(resolved) };
      let rememberedRow = libraryRef.current.history.find((entry) => sameSeries(entry, seed));
      const favoriteRow = libraryRef.current.favorites.find((entry) => sameSeries(entry, seed));
      item = { ...item, ...seriesSyncMetadata(favoriteRow), ...seriesSyncMetadata(rememberedRow), ...seriesSyncMetadata(resolved) };
      if (needsSeriesPoint(libraryRef.current, seed)) {
        const owner = libraryRef.current.owner;
        try { const result = await nativeCall('getSeriesHistory', { seriesId: seed.seriesId }, 10000); if (!current || owner !== libraryRef.current.owner) return; if (result?.owner !== owner || result.history && result.history.seriesId !== seed.seriesId) throw new Error('剧集账号状态不匹配'); const row = result.history; if (row) { setPointEntry({ ...row, __owner: owner }); item = { ...item, ...seriesSyncMetadata(row), ...seriesSyncMetadata(resolved) }; if (row.index > 0 && typeof row.vid === 'string') rememberedRow = row; } setPointError(false); }
        catch (_) { if (current && owner === libraryRef.current.owner) { setPointError(true); setFavoriteError(POINT_FAVORITE_ERROR); setResumeError(POINT_RESUME_ERROR); } }
      }
      if (!current || !isSeasonCurrent()) return;
      setState({ busy: false, item });
      onDetailResolved(item);
      const remembered = initialVid || rememberedRow?.vid;
      const first = item.episodes?.[0];
      setSelectedVid(item.episodes?.some((episode) => String(episode.vid) === String(remembered)) ? remembered : first?.vid || null);
    }).catch((error) => {
      if (!current) return;
      const message = errorText(error);
      if (detailRetried.current !== seed.seriesId && /超时|网络|连接|为空|暂未返回该剧分集/.test(message)) {
        detailRetried.current = seed.seriesId;
        setState({ busy: true });
        setTimeout(() => { if (current) setReload((value) => value + 1); }, 800);
        return;
      }
      setState({ busy: false, error: `《${seed.title || '这部剧'}》分集未加载成功。${message}` });
    });
    return () => { current = false; };
  }, [seed.seriesId, initialVid, reload, library.owner, isTv]);
  // A same-owner cloud refresh may change a row omitted from the bounded lists.
  // Re-read that point without re-fetching source detail or moving the user's selection.
  useEffect(() => {
    if (!state.item || typeof library.owner !== 'string') return;
    const clearPointErrors = () => { setPointError(false); setFavoriteError(value => value === POINT_FAVORITE_ERROR ? '' : value); setResumeError(value => value === POINT_RESUME_ERROR ? '' : value); };
    if (!needsSeriesPoint(library, seed)) { setPointEntry(null); setPointBusy(false); clearPointErrors(); return; }
    let current = true;
    const owner = library.owner; setPointBusy(true);
    nativeCall('getSeriesHistory', { seriesId: seed.seriesId }, 10000).then(result => {
      if (!current || owner !== libraryRef.current.owner) return;
      if (result?.owner !== owner || result.history && result.history.seriesId !== seed.seriesId) throw new Error('剧集账号状态不匹配');
      setPointEntry(result.history ? { ...result.history, __owner: owner } : null); clearPointErrors();
    }).catch(() => { if (current && owner === libraryRef.current.owner) { setPointError(true); setFavoriteError(POINT_FAVORITE_ERROR); setResumeError(POINT_RESUME_ERROR); } })
      .finally(() => { if (current && owner === libraryRef.current.owner) setPointBusy(false); });
    return () => { current = false; };
  }, [library]);
  const item = state.item || seed;
  const following = reservations?.follows.some(row => row.seriesId === item.seriesId);
  const latestEpisode = (state.item?.episodes || []).reduce((latest, row) => Math.max(latest, row.index || 0), 0);
  const isFavorite = pointEntry && pointEntry.__owner === library.owner ? pointEntry.favoriteAt > 0 : library.favorites.some((entry) => sameSeries(entry, item));
  const episode = state.item?.episodes?.find((entry) => String(entry.vid) === String(selectedVid));
  // The collapsed row shows a single line; long synopses offer an inline expander.
  // Length is deterministic here — DOM measurement raced layout in embedded WebViews.
  const synopsisLong = (item.description || '').length > 60;
  const lastWatchedVid = library.history.find((entry) => sameSeries(entry, item))?.vid || (pointEntry?.__owner === library.owner && pointEntry?.seriesId === item.seriesId ? pointEntry.vid : null);
  const episodes = state.item?.episodes || [];
  // Batch range derives from the loaded directory; the inputs reset when it changes.
  const batchCount = Math.max(0, Math.min(Number(batchEnd) || 0, episodes.length) - Math.max(1, Number(batchStart) || 1) + 1);
  const batchRangeValid = batchCount > 0 && Number(batchStart) >= 1 && Number(batchEnd) <= episodes.length;
  useEffect(() => { if (!batch?.running) { setBatchStart('1'); setBatchEnd(String(episodes.length || 1)); } }, [episodes.length]);
  const selectedPosition = episodes.findIndex((entry) => String(entry.vid) === String(selectedVid));
  const grouped = !isTv && episodes.length > 30;
  const groupCount = Math.ceil(episodes.length / 30);
  const visibleEpisodes = grouped ? episodes.slice(episodeGroup * 30, episodeGroup * 30 + 30) : episodes;
  // Returning from continuous playback reveals the last watched group without
  // launching a video. Browsing a group never changes the playback selection.
  useEffect(() => { if (grouped && selectedPosition >= 0) setEpisodeGroup(Math.floor(selectedPosition / 30)); }, [grouped, selectedVid, state.item]);
  useEffect(() => { if (opError) operationError.current?.scrollIntoView({ block: 'nearest' }); }, [opError]);
  const locateEpisode = () => {
    if (selectedPosition < 0) return;
    setEpisodeGroup(Math.floor(selectedPosition / 30));
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const button = episodeGrid.current?.querySelector('[aria-pressed="true"]');
      button?.focus({ preventScroll: true });
      button?.scrollIntoView({ block: 'center', inline: 'nearest' });
    }));
  };
  useEffect(() => { if (syncReturnedEpisode.current && lastWatchedVid && state.item?.episodes?.some((entry) => String(entry.vid) === String(lastWatchedVid))) { syncReturnedEpisode.current = false; setSelectedVid(lastWatchedVid); } }, [lastWatchedVid]);
  const changePreference = (key) => setPreferences((previous) => {
    const next = { ...previous, [key]: !previous[key] };
    setPlaybackPreference(key, next[key]);
    return next;
  });
  const favorite = async () => {
    if (favoritePending.current || pointError || pointBusy) return;
    const owner = libraryRef.current.owner; favoritePending.current = true;
    setFavoriteBusy(true); setFavoriteError('');
    try { const result = await nativeCall('toggleFavorite', { series: compactSeries(item) }); if (mounted.current && owner === libraryRef.current.owner && (result.owner === undefined || result.owner === owner)) { setPointEntry(null); onLibrary(result); } }
    catch (error) { if (mounted.current && owner === libraryRef.current.owner) setFavoriteError(errorText(error)); }
    finally { favoritePending.current = false; if (mounted.current) setFavoriteBusy(false); }
  };
  const startBatch = async (start, end) => {
    if (batch?.running || !isSeasonCurrent() || mediaBusy) return;
    const list = episodes.filter(entry => entry.index >= start && entry.index <= end);
    if (!list.length) { notify('这个范围内没有剧集'); return; }
    batchStop.current = false;
    setBatch({ running: true, total: list.length, done: 0, failed: [], start, end });
    let failed = [];
    for (const target of list) {
      if (batchStop.current || !mounted.current || !isSeasonCurrent()) { setBatch(previous => previous && { ...previous, running: false, stopped: true }); return; }
      try {
        const options = await nativeCall('getPlaybackOptions');
        if (batchStop.current || !mounted.current) { setBatch(previous => previous && { ...previous, running: false, stopped: true }); return; }
        if (!isTv) {
          await nativeCall('download', { series: compactSeries(item), episode: compactEpisode(target), quality: options.quality });
        } else {
          const video = await source.playback(item.seriesId, target.vid, { quality: options.quality });
          if (batchStop.current || !mounted.current) { setBatch(previous => previous && { ...previous, running: false, stopped: true }); return; }
          const playInfo = { ...video, contentKey: video.contentKey ?? null, source: video.source || 'web', codec: video.codec || '', userAgent: video.userAgent || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36', referer: video.referer ?? (['app', 'api'].includes(video.source) ? '' : 'https://hongguoduanju.com/'), vid: target.vid };
          await nativeCall('download', { series: compactSeries(item), episode: compactEpisode(target), quality: options.quality, speed: options.speed, url: playInfo.url, playInfo }, 90000);
        }
        setBatch(previous => previous && { ...previous, done: previous.done + 1 });
      } catch (error) {
        failed = [...failed, { index: target.index, reason: errorText(error) }];
        setBatch(previous => previous && { ...previous, done: previous.done + 1, failed });
      }
    }
    setBatch(previous => previous && { ...previous, running: false });
    notify(failed.length ? `批量下载完成：${list.length - failed.length} 集入队，${failed.length} 集失败` : `批量下载完成：${list.length} 集已全部入队`);
  };
  const run = async (action, target = episode) => {
    if (!isSeasonCurrent() || !target || mediaBusy || dispatchedPlay.current || activeOperation.current?.action === 'download') return;
    if (activeOperation.current?.action === action && String(activeOperation.current.vid) === String(target.vid)) return;
    // The event's episode, not a future React state update, is authoritative.
    // Different pending play choices supersede one another; repeated confirms
    // on the same episode coalesce before any asynchronous bridge work starts.
    const request = { action, vid: target.vid };
    activeOperation.current = request;
    const current = () => mounted.current && isSeasonCurrent() && activeOperation.current === request;
    setOperation(action); setOpError(null); setResumeError('');
    if (action === 'download') onSeasonLock(true);
    try {
      const options = await nativeCall('getPlaybackOptions');
      if (!current()) return;
      setMediaOptions(options);
      const params = { series: compactSeries(item), episode: compactEpisode(target), quality: options.quality, speed: options.speed };
      if (action === 'play') {
        // Initial, selected and continuous episodes now use the same native
        // resolver/fallback state machine. No JS preflight can fail beforehand.
        Object.assign(params, { episodes: item.episodes.map(compactEpisode), ...preferences, resolveInPlayer: true });
        if (resumeIntent?.recommendations?.[0]?.seriesId === item.seriesId) {
          params.recommendations = resumeIntent.recommendations;
          if (resumeIntent.recommendationCursor) params.recommendationCursor = resumeIntent.recommendationCursor;
        }
        // Only the selected season enters native playback/casting. Manual season
        // discovery and history navigation must not delay play or extend its queue.
        assertPlaybackRequestSize(params);
        dispatchedPlay.current = request; setPlayDispatched(true); onSeasonLock(true);
      } else if (isTv) {
        // Manual downloads keep their exact chosen quality and existing model.
        const video = await source.playback(item.seriesId, target.vid, { quality: options.quality });
        if (!current()) return;
        const playInfo = { ...video, contentKey: video.contentKey ?? null, source: video.source || 'web', codec: video.codec || '', userAgent: video.userAgent || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36', referer: video.referer ?? (['app', 'api'].includes(video.source) ? '' : 'https://hongguoduanju.com/'), vid: target.vid };
        Object.assign(params, { url: playInfo.url, playInfo });
      }
      const result = await nativeCall(action, params);
      if (current() && action === "play" && resumeIntent?.direct && result?.started) onBack();
      if (current() && action === 'download') notify(`第 ${target.index} 集已加入下载队列`);
    } catch (error) { if (current()) { const text = errorText(error); setOpError({ text: /HTTP\s*404/i.test(text) ? '官网当前未提供本集片源（HTTP 404）。公开网页片源与官方 App 的剧集范围可能不同。' : text, action, episode: target }); } }
    finally {
      if (dispatchedPlay.current === request) { dispatchedPlay.current = null; if (mounted.current) setPlayDispatched(false); }
      if (current()) { activeOperation.current = null; setOperation(null); onSeasonLock(false); }
    }
  };
  const playEpisode = (entry) => {
    if (mediaBusy || dispatchedPlay.current || activeOperation.current?.action === 'download') return;
    consumedResume.current = resumeIntent?.token; syncReturnedEpisode.current = false; setSelectedVid(entry.vid);
    run('play', entry);
  };
  useEffect(() => {
    if (!resumeIntent || consumedResume.current === resumeIntent.token || state.busy || state.error || !state.item) return;
    consumedResume.current = resumeIntent.token;
    const target = state.item.seriesId === resumeIntent.seriesId && (resumeIntent.vid == null
      ? episode || state.item.episodes[0] : state.item.episodes.find(entry => entry.vid === resumeIntent.vid));
    if (!target) {
      setSelectedVid(null);
      setResumeError(resumeIntent.shared ? '当前目录中没有链接指定的这一集，请手动选择。' : '上次观看的分集已不在当前目录，请手动选择；未自动播放其他集。');
      return;
    }
    setSelectedVid(target.vid); run('play', target);
  }, [state.item, resumeIntent?.token]);
  const synopsis = !isTv && synopsisLong ? (
    <div className="desc-row">
      <p ref={description} id="detail-description" className={`detail-description${!descriptionExpanded ? ' description-collapsed' : ''}`}>{item.description || '暂无剧情简介。'}</p>
      <button className="description-toggle" type="button" aria-expanded={descriptionExpanded} aria-controls="detail-description" onClick={() => setDescriptionExpanded(value => !value)}>{descriptionExpanded ? '收起' : '展开'}</button>
    </div>
  ) : <p ref={description} id="detail-description" className="detail-description">{item.description || '暂无剧情简介。'}</p>;
  const separateSynopsis = polishUi && !isTv;
  return <div className="detail-page">
    <div className="detail-scroll">
    <button className="back-button" onClick={onBack}><ChevronRight size={20} />返回</button>
    <div className="season-detail-panel" {...seasonPanel}>
    {resumeError && <p className="resume-error" role="alert">{resumeError}</p>}
    <Status busy={state.busy} error={state.error} onRetry={() => setReload((n) => n + 1)}>
      <section className="detail-summary">
        <DetailCover key={item.coverUrl} url={item.coverUrl} />
        <div className="detail-copy">
          <h1 className="title-clamp">{item.title}</h1>
          <div className="detail-chips">
            <span className="chip chip-strong">{item.episodeLabel || (item.episodeCount ? `全 ${item.episodeCount} 集` : '剧集详情')}</span>
            {(item.tags || []).slice(0, 3).map(tag => <span key={tag} className="chip">{tag}</span>)}
            <button type="button" className={`favorite-chip chip-fav${isFavorite ? ' on' : ''}`} onClick={favorite} disabled={favoriteBusy || pointError || pointBusy} aria-pressed={isFavorite}>
              <Heart size={16} />{favoriteBusy ? '保存中…' : isFavorite ? '已追' : '追剧'}
            </button>
            {reservations && <button type="button" className="favorite-chip chip-fav" aria-pressed={following}
              disabled={reservations.busy || (!following && !latestEpisode)}
              onClick={() => reservations.toggleFollow(item, !following, latestEpisode)}>
              <Bell size={16} />{following ? '已开启更新提醒' : '更新提醒'}
            </button>}
            {!isTv && <button type="button" className="favorite-chip chip-fav share-chip" aria-label="分享短剧"
              onClick={() => nativeCall('shareSeries', { seriesId: item.seriesId }).catch(cause => notify(errorText(cause)))}><Share2 size={16} /></button>}
            {!isTv && episode && <button type="button" className="favorite-chip chip-fav" aria-label={`分享第 ${episode.index} 集`}
              onClick={() => nativeCall('shareSeries', { seriesId: item.seriesId, vid: episode.vid }).catch(cause => notify(errorText(cause)))}>分享本集</button>}
          </div>
          {!separateSynopsis && synopsis}
          {reservations?.error && <p className="text-error" role="alert">{reservations.error}</p>}
          {favoriteError && <p className="text-error" role="alert">{favoriteError} {pointError ? <button type="button" className="button" onClick={() => setReload(n => n + 1)}>重试剧集状态</button> : "点击追剧按钮重试。"}</p>}
        </div>
        {separateSynopsis && <div className="detail-synopsis">{synopsis}</div>}
      </section>
    </Status>
    {!isTv && !state.busy && !state.error && state.item && <PublisherPanel key={state.item.seriesId} series={state.item} onOpen={onOpen} />}
    {seasonSelector}
    {!state.busy && !state.error && state.item && <>
      <section className="episode-section"><header><h2>选集</h2><span className="episode-count">{state.item?.episodes?.length || 0} 集</span><button className="text-toggle" type="button" disabled={!!batch?.running || mediaBusy} onClick={() => setBatchPanel(value => !value)}>{batchPanel ? '收起' : '批量下载'}</button></header>
      {!isTv && (state.item.cachedDirectory || state.item.episodeCount > episodes.length) && (
        <p role="status">{state.item.cachedDirectory
          ? '暂时无法刷新，正在显示最近的选集列表。播放仍需联网。'
          : `已加载 ${episodes.length} / ${state.item.episodeCount} 集`}
          <button className="text-toggle" type="button" disabled={!!operation || batch?.running}
            onClick={() => setReload(n => n + 1)}>重新加载分集</button>
        </p>
      )}
      {batchPanel && <div className="batch-panel" role="group" aria-label="批量下载">
        <div className="batch-range">
          <label htmlFor="batch-start">起始集<input id="batch-start" type="number" min={1} max={episodes.length} value={batchStart} onChange={(event) => setBatchStart(event.target.value)} /></label>
          <label htmlFor="batch-end">结束集<input id="batch-end" type="number" min={1} max={episodes.length} value={batchEnd} onChange={(event) => setBatchEnd(event.target.value)} /></label>
        </div>
        <p className="account-note">按所选清晰度缓存，失败的集数会跳过。离开本页将停止添加任务，已加入的下载继续进行。</p>
        {batch?.running ? <div className="batch-progress" role="status">
          <p>批量下载中：已完成 {batch.done} / {batch.total}{batch.failed.length ? ` · 失败 ${batch.failed.length}` : ''}</p>
          <progress value={batch.done} max={batch.total} aria-label="批量下载进度" />
          <div className="about-links"><button type="button" className="button" onClick={() => { batchStop.current = true; }}>停止后续取源</button></div>
          {!!batch.failed.length && <p className="text-error">{batch.failed.map(failure => `第 ${failure.index} 集：${failure.reason}`).join('；')}</p>}
        </div> : <div className="about-links"><button type="button" className="button primary" disabled={!batchRangeValid} onClick={() => startBatch(Number(batchStart), Number(batchEnd))}>开始下载 {batchCount} 集</button></div>}
      </div>}
      <div className="episode-browser" hidden={!grouped}><label htmlFor="episode-range"><select id="episode-range" aria-label="分集范围" value={episodeGroup} onChange={(event) => setEpisodeGroup(Number(event.target.value))}>{Array.from({ length: groupCount }, (_, group) => <option key={group} value={group}>第 {group * 30 + 1}–{Math.min((group + 1) * 30, episodes.length)} 集</option>)}</select></label><button className="button" type="button" disabled={!episode} onClick={locateEpisode}>定位第 {episode?.index || '—'} 集</button></div><div ref={episodeGrid} className="episode-grid" role="group" aria-label="选择剧集">{visibleEpisodes.map((entry) => <button key={`${entry.index}-${entry.vid}`} disabled={operation === 'download' || mediaBusy || playDispatched} title={`播放第 ${entry.index} 集`} aria-label={`播放第 ${entry.index} 集`} aria-pressed={String(entry.vid) === String(selectedVid)} onClick={() => playEpisode(entry)}><span>{entry.index}</span></button>)}</div>{!state.item?.episodes?.length && <p className="empty-episodes">当前没有剧集。</p>}</section>
      <details className="detail-settings" open={isTv ? true : undefined}><summary>播放设置<ChevronRight size={16} /></summary>
      <section className="playback-settings" aria-label="清晰度与倍速">
        <div className="playback-setting"><div><h2>清晰度</h2><p>播放失败时自动尝试较低清晰度，缓存仍按所选清晰度。</p></div><select aria-label="清晰度" value={mediaOptions.quality} disabled={!!operation || mediaBusy} onChange={event => changeMediaOption('quality', event.target.value)}><option value="auto">自动</option><option value="720p">720p 及以上</option><option value="1080p">1080p 及以上</option><option value="2160p">4K（片源和设备须支持）</option></select></div>
        <div className="playback-setting"><div><h2>播放倍速</h2><p>仅影响播放，不改变缓存文件。</p></div><select aria-label="播放倍速" value={mediaOptions.speed} disabled={!!operation || mediaBusy} onChange={event => changeMediaOption('speed', Number(event.target.value))}>{(mediaOptions.supportedSpeeds || [0.75, 1, 1.25, 1.5, 2]).map(speed => <option key={speed} value={speed}>{speed}×</option>)}</select></div>
        {mediaError && <p className="text-error" role="alert">{mediaError}</p>}
      </section>
      <section className="playback-settings" aria-label="播放设置">{isTv && <AutoplaySetting enabled={preferences.autoplay} onChange={() => changePreference('autoplay')} disabled={!!operation} />}<div className="playback-setting"><div><h2>清理已看播放缓存</h2><p>保留当前集和前一集，手动下载不受影响。</p></div><button className="setting-switch" type="button" role="switch" aria-checked={preferences.cleanupPlaybackCache} aria-label="清理已看播放缓存" disabled={!!operation} onClick={() => changePreference('cleanupPlaybackCache')}>{preferences.cleanupPlaybackCache ? '开启' : '关闭'}</button></div></section>
      </details>
      {!isTv && <ReviewsPanel key={state.item.seriesId} seriesId={state.item.seriesId} />}
      {opError && <div ref={operationError} className="operation-error" role="alert"><p>{opError.text}</p><button className="button" onClick={() => run(opError.action, opError.episode)}>重试{opError.action === 'play' ? '播放' : '下载'}</button></div>}
    </>}
    </div>
    </div>
    {!state.busy && !state.error && state.item && <div className="play-actions">{!episode && <p role="status">选择要播放的集数</p>}<div><button className="button primary dock-play" disabled={!episode || !!operation || mediaBusy} onClick={() => run('play')}><Play />{operation === 'play' ? '正在打开…' : episode ? `${String(episode.vid) === String(lastWatchedVid) ? '继续播放' : '播放'} · 第 ${episode.index} 集` : '播放'}</button><button className="button dock-download" disabled={!episode || !!operation || mediaBusy} onClick={() => run('download')} aria-label="下载本集"><Download />{operation === 'download' ? '准备中…' : '缓存'}</button></div></div>}
  </div>;
}

/** Spatial D-pad navigation: only visible enabled controls participate.
 * Geometry and edge rules live in tv-navigation.mjs: left/right stays inside
 * the focused grid (poster/episode/chips) so grid edges stop there instead of
 * jumping to the sidebar, and the first press after focus loss lands on main
 * content instead of the first sidebar item. */
function useTvNavigation(isTv) {
  useEffect(() => {
    if (!isTv) return;
    // Horizontal grids whose rows must not leak focus sideways. The sidebar
    // stays out: it is a vertical list, and right must leave into content.
    const GRID_SELECTORS = '.poster-grid,.episode-grid,.category-tabs,.section-tabs';
    const keydown = (event) => {
      if (event.defaultPrevented) return;
      if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Enter'].includes(event.key)) return;
      const focused = document.activeElement;
      if (event.key === 'Enter') {
        if (focused?.matches('button, [role="button"], summary')) { event.preventDefault(); focused.click(); }
        return;
      }
      if (focused?.matches('input,textarea') && ['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
      // The account form is a linear task. Spatial scoring otherwise jumps from
      // a wide password input to distant cache controls rather than Login.
      const accountForm = focused?.closest('.account-form');
      if (accountForm && ['ArrowUp', 'ArrowDown'].includes(event.key)) {
        const fields = [...accountForm.querySelectorAll('input:not(:disabled),button:not(:disabled)')].filter(element => element.getClientRects().length);
        const at = fields.indexOf(focused), next = at + (event.key === 'ArrowDown' ? 1 : -1);
        if (at >= 0 && next >= 0 && next < fields.length) {
          event.preventDefault(); fields[next].focus(); fields[next].scrollIntoView({ block: 'nearest', inline: 'nearest' }); return;
        }
      }
      if (focused?.matches('.license-text') && ['ArrowUp', 'ArrowDown'].includes(event.key)) {
        const down = event.key === 'ArrowDown';
        if (down ? focused.scrollTop + focused.clientHeight < focused.scrollHeight - 1 : focused.scrollTop > 0) {
          event.preventDefault();
          focused.scrollTop += (down ? 1 : -1) * focused.clientHeight * 0.7;
          return;
        }
      }
      const controls = [...document.querySelectorAll('button:not(:disabled),input:not(:disabled),select:not(:disabled),a[href],[tabindex="0"]')]
        .filter((element) => element.getClientRects().length && getComputedStyle(element).visibility !== 'hidden'
          && (!element.matches('.season-choice[role="tab"]') || element.tabIndex >= 0 || element === focused))
        .map((element) => ({ element, rect: element.getBoundingClientRect(), boundary: element.closest(GRID_SELECTORS),
          poster: element.classList.contains('poster'), nav: !!element.closest('.app-nav') }));
      if (!controls.length) { event.preventDefault(); return; }
      event.preventDefault();
      const current = controls.find((control) => control.element === focused);
      const target = current ? pickSpatialCandidate(controls, current, event.key) : pickInitialControl(controls);
      if (target) { target.element.focus(); target.element.scrollIntoView({ block: 'nearest', inline: 'nearest' }); }
    };
    document.addEventListener('keydown', keydown);
    return () => document.removeEventListener('keydown', keydown);
  }, [isTv]);
}

/** Remote announcement dialog: urgent waits for acknowledgement, normal auto-collapses. */
function AnnouncementDialog({ announcement, onClose }) {
  const [remaining, setRemaining] = useState(30);
  const urgent = announcement.urgent === true;
  const link = announcementLink(announcement.body);
  useEffect(() => {
    if (urgent) return undefined;
    const timer = setInterval(() => setRemaining(value => value - 1), 1000);
    return () => clearInterval(timer);
  }, [urgent]);
  useEffect(() => { if (!urgent && remaining <= 0) onClose(''); }, [remaining, urgent, onClose]);
  return <div className="announcement-overlay" role="dialog" aria-modal="true" aria-label={urgent ? '紧急公告' : '公告'}>
    <div className="announcement-card">
      <p className={`announcement-tag${urgent ? ' urgent' : ''}`}>{urgent ? '紧急公告' : '公告'}</p>
      <h2>{announcement.title}</h2>
      <p className="announcement-body">{announcement.body}</p>
      {link && <div className="announcement-actions"><button type="button" className="button" onClick={() => { nativeCall('openExternal', { url: link }).catch(() => { }); }}><ExternalLink />在浏览器打开链接</button></div>}
      <div className="announcement-actions">
        {urgent
          ? <button type="button" className="button primary" onClick={() => onClose('')}>知道了</button>
          : <>
            <button type="button" className="button" onClick={() => onClose('day')}>今日不再提醒</button>
            <button type="button" className="button" onClick={() => onClose('version')}>更新前不再提醒</button>
          </>}
      </div>
      {!urgent && remaining > 0 && <p className="announcement-count">{remaining} 秒后自动收起</p>}
    </div>
  </div>;
}

/** About-page switches for the two announcement channels plus a manual view. */
function AnnouncementSettings({ announcementsRef, notify }) {
  const [preferences, setPreferences] = useState(null);
  const [manual, setManual] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { const service = announcementsRef.current?.service; if (service) setPreferences(service.getPreferences()); }, [announcementsRef]);
  const toggle = key => {
    const service = announcementsRef.current?.service; if (!service || !preferences) return;
    const result = service.setPreferences({ [key]: !preferences[key] });
    if (result.success) { setPreferences(result.preferences); setError(''); } else setError(result.error);
  };
  const view = async () => {
    const service = announcementsRef.current?.service; if (!service) return;
    setBusy(true); setError('');
    try { const result = await service.manual(); setManual(result); if (result.error) setError(result.error); }
    catch (failure) { setError(errorText(failure)); }
    finally { setBusy(false); }
  };
  return <section className="about-section announcement-settings" aria-label="公告设置" id="settings-announcements">
    <h2>公告</h2>
    {preferences && <div className="announcement-switches">
      <label><input type="checkbox" checked={preferences.normalEnabled} onChange={() => toggle('normalEnabled')} />普通公告（版本更新等说明）</label>
      <label><input type="checkbox" checked={preferences.emergencyEnabled} onChange={() => toggle('emergencyEnabled')} />紧急公告（服务异常等必要通知）</label>
    </div>}
    {error && <p className="text-error" role="alert">{error}</p>}
    <div className="about-links"><button className="button" disabled={busy} onClick={view}>{busy ? '正在读取…' : '查看当前公告'}</button></div>
    {manual?.announcement && <div className="announcement-manual">
      <p className="announcement-tag">{manual.announcement.urgent ? '紧急公告' : '公告'}</p>
      <p><strong>{manual.announcement.title}</strong></p>
      <p className="announcement-body">{manual.announcement.body}</p>
      <div className="about-links"><button className="button" onClick={() => setManual(null)}>收起</button></div>
    </div>}
  </section>;
}

const SESSION_KEY = 'hongguo.session.v1';
// MainActivity appends restore=1 when the system recreated the activity after a
// background process death; only that path reopens the last browsing session.
const PROCESS_RESTORED = typeof window !== 'undefined' && /(?:^|[?&])restore=1(?:&|$)/.test(window.location.search || '');
const readSession = () => {
  try {
    const saved = JSON.parse(localStorage.getItem(SESSION_KEY) || 'null');
    if (!saved || typeof saved !== 'object') return null;
    const tab = saved.tab === 'reservations' || NAV.some(entry => entry.id === saved.tab) ? saved.tab : 'discover';
    const id = String(saved.detail?.seriesId || '');
    const seriesId = /^[1-9][0-9]{0,29}$/.test(id) && !isRetiredSeriesId(id) ? id : null;
    const upcoming = saved.detail?.upcoming === true ? { upcoming: true, expected: String(saved.detail.expected || '').slice(0, 80) } : {};
    return { tab, detail: seriesId ? { seriesId, title: String(saved.detail.title || ''), ...upcoming } : null };
  } catch { return null; }
};

const APPEARANCE = { system: '跟随系统', light: '浅色', dark: '深色' };
const APPEARANCE_KEY = 'hongguo:appearance:v1';

function useAppearance() {
  const [appearance, choose] = useState(() => {
    try {
      const saved = localStorage.getItem(APPEARANCE_KEY);
      if (Object.prototype.hasOwnProperty.call(APPEARANCE, saved)) return saved;
    } catch {}
    return 'system';
  });
  const setAppearance = mode => {
    choose(mode);
    try { localStorage.setItem(APPEARANCE_KEY, mode); } catch {}
  };
  return [appearance, setAppearance];
}

export default function App() {
  const [appearance, setAppearance] = useAppearance();
  const [systemDark, setSystemDark] = useState(() => window.matchMedia('(prefers-color-scheme: dark)').matches);
  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const changed = ({ matches }) => setSystemDark(matches);
    if (typeof media.addEventListener !== 'function') {
      media.addListener(changed);
      return () => media.removeListener(changed);
    }
    media.addEventListener('change', changed);
    return () => media.removeEventListener('change', changed);
  }, []);
  const colorScheme = appearance === 'system' ? (systemDark ? 'dark' : 'light') : appearance;
  const restored = PROCESS_RESTORED ? readSession() : null;
  const [tab, setTab] = useState(() => restored?.tab || 'discover');
  const [detail, setDetail] = useState(null);
  const [libraryStart, setLibraryStart] = useState(null);
  const [browseStart, setBrowseStart] = useState(null);
  const [actorQuery, setActorQuery] = useState(null);
  const androidPackage = typeof __HONGGUO_PACKAGED_ANDROID__ !== 'undefined' && __HONGGUO_PACKAGED_ANDROID__;
  const juguoApi = androidPackage || typeof window === 'undefined' ? undefined : window.JuguoDesktop;
  const juguoSettings = useJuguoSettings(juguoApi);
  const juguoEnabled = !!juguoApi && juguoSettings.enabled;
  const polishUi = !juguoApi;
  const [info, setInfo] = useState({ isTv: false, version: '' });
  const reservationEnabled = androidPackage && !!info.version && !info.isTv;
  const reservations = useReservations(reservationEnabled);
  const [infoError, setInfoError] = useState('');
  const [library, setLibrary] = useState(EMPTY_LIBRARY);
  const [libraryBusy, setLibraryBusy] = useState(true);
  const [libraryError, setLibraryError] = useState('');
  const [notice, setNotice] = useState('');
  const [accountFocus, setAccountFocus] = useState(0);
  const content = useRef(null);
  const lastDetailFocus = useRef(null);
  const libraryReadEpoch = useRef(0);
  const libraryOwner = useRef(null);
  const accountTransition = useRef(false);
  const previousScroll = useRef(0);
  const noticeTimer = useRef(null);
  const loadInfo = useCallback(async () => { try { const result = await nativeCall('getInfo'); setInfo(result); setInfoError(''); } catch (error) { setInfoError(errorText(error)); } }, []);
  const loadLibrary = useCallback(async () => { if (accountTransition.current) return; const epoch = ++libraryReadEpoch.current; setLibraryBusy(true); setLibraryError(''); try { const result = await nativeCall('getLibrary'); if (epoch !== libraryReadEpoch.current) return; if (typeof result.owner === "string") libraryOwner.current = result.owner; setLibrary({ favorites: result.favorites || [], history: result.history || [], projection: result.projection || null, owner: result.owner }); setLibraryError(''); } catch (error) { if (epoch === libraryReadEpoch.current) setLibraryError(errorText(error)); } finally { if (epoch === libraryReadEpoch.current) setLibraryBusy(false); } }, []);
  const replaceLibrary = useCallback(value => { libraryReadEpoch.current++; setLibrary(value); setLibraryBusy(false); }, []);
  const notify = useCallback((text) => { setNotice(text); clearTimeout(noticeTimer.current); noticeTimer.current = setTimeout(() => setNotice(''), 4500); }, []);
  const miniPlayer = useMiniPlayer(androidPackage && !info.isTv, notify);
  const [phoneOrder, setPhoneOrder] = useState(readPhoneNavigation);
  const changePhoneOrder = order => {
    try { storePhoneNavigation(order); setPhoneOrder(order); }
    catch (_) { notify('底栏设置未保存，请重试。'); }
  };
  const [announcement, setAnnouncement] = useState(null);
  const announcements = useRef(null);
  // Remote announcements: startup check plus a five-minute emergency watch, once the
  // version is known. Failures never surface; only validated announcements render.
  useEffect(() => {
    if (!info.version) return undefined;
    if (!announcements.current || announcements.current.version !== info.version) {
      try { announcements.current = { version: info.version, service: createAnnouncements((method, params, timeout) => nativeCall(method, params, timeout), info.version) }; }
      catch { return undefined; }
    }
    const service = announcements.current.service;
    let stopped = false;
    const check = () => service.check().then(result => { if (!stopped && result?.announcement) setAnnouncement(result.announcement); }).catch(() => { });
    check();
    const timer = setInterval(() => { if (document.visibilityState !== 'hidden') check(); }, 5 * 60 * 1000);
    return () => { stopped = true; clearInterval(timer); };
  }, [info.version]);
  useEffect(() => {
    loadInfo(); loadLibrary();
    const refresh = event => { const owner = event?.detail?.owner; if (typeof owner === 'string' && owner !== libraryOwner.current) { libraryOwner.current = owner; libraryReadEpoch.current++; setLibrary({ ...EMPTY_LIBRARY }); setLibraryError(''); } loadLibrary(); };
    const changing = () => { accountTransition.current = true; libraryReadEpoch.current++; libraryOwner.current = null; setLibrary({ ...EMPTY_LIBRARY }); setLibraryBusy(true); setLibraryError(''); };
    const settled = () => { accountTransition.current = false; loadLibrary(); };
    window.addEventListener('androidresume', refresh);
    window.addEventListener('androidaccountchanged', refresh);
    window.addEventListener('androidaccountchanging', changing);
    window.addEventListener('androidaccountsettled', settled);
    return () => {
      libraryReadEpoch.current++;
      window.removeEventListener('androidresume', refresh);
      window.removeEventListener('androidaccountchanged', refresh);
      window.removeEventListener('androidaccountchanging', changing);
      window.removeEventListener('androidaccountsettled', settled);
      clearTimeout(noticeTimer.current);
    };
  }, [loadInfo, loadLibrary]);
  useEffect(() => { document.documentElement.dataset.tv = String(!!info.isTv); }, [info.isTv]);
  useTvNavigation(!!info.isTv);
  const closeDetail = useCallback(() => { setDetail(current => current?.parent || null); setTimeout(() => lastDetailFocus.current?.isConnected && lastDetailFocus.current.focus(), 0); }, []);
  const sharedLinkRevision = useRef(0);
  const openDetail = (series, vid, direct = false, { shareToken = 0, recommendations, recommendationCursor } = {}) => {
    if (isRetiredSeriesId(series?.seriesId)) { notify('原黄果来源已移除，观看记录仍保留。'); return; }
    lastDetailFocus.current = document.activeElement;
    previousScroll.current = content.current?.scrollTop || 0;
    setDetail({ seed: series, initialVid: vid, shareToken, resumeIntent: direct ? { token: shareToken, seriesId: String(series.seriesId), vid, direct: true, shared: !!shareToken, recommendations, recommendationCursor } : null });
  };
  const openPlayback = info.isTv ? undefined : (series, vid) => openDetail(series, vid, true);
  const openRecommendation = info.isTv ? undefined : (items, recommendationCursor) => openDetail(items[0], undefined, true, {
    recommendations: items.map(({ seriesId }) => ({ seriesId })), recommendationCursor,
  });
  const openShareLink = ({ seriesId, vid }) => openDetail({ seriesId, title: '' }, vid, !!vid, { shareToken: ++sharedLinkRevision.current });
  const navigate = (id, view = null) => {
    if (id === 'juguo' && !juguoEnabled) return;
    if (id === 'library') setLibraryStart(view);
    if (id === 'discover') setBrowseStart(view);
    if (id === 'search') setActorQuery(view);
    if (id === tab && content.current) content.current.scrollTop = 0;
    previousScroll.current = 0; setDetail(null); setTab(id);
  };
  // Keep the browsing position so a background process death can reopen it.
  useEffect(() => {
    const seed = detail?.seed || null;
    const seriesId = seed && /^[1-9][0-9]{0,29}$/.test(String(seed.seriesId || '')) ? String(seed.seriesId) : null;
    const upcoming = seed?.upcoming ? { upcoming: true, expected: seed.expected } : {};
    try { localStorage.setItem(SESSION_KEY, JSON.stringify({ tab, detail: seriesId ? { seriesId, title: String(seed.title || ''), ...upcoming } : null, at: Date.now() })); } catch { }
  }, [tab, detail]);
  useEffect(() => { if (restored?.detail) openDetail(restored.detail); }, []);
  useEffect(() => { if (tab === 'juguo' && !juguoEnabled) setTab('discover'); }, [tab, juguoEnabled]);
  const closeAnnouncement = mode => {
    const current = announcement;
    setAnnouncement(null);
    if (!current || !announcements.current?.service) return;
    // An urgent dialog is marked seen even when the store write fails; the service
    // reports that, not the UI. Normal dialogs silence by day or by version.
    const result = current.urgent ? announcements.current.service.acknowledge(current.id)
      : ['day', 'version'].includes(mode) ? announcements.current.service.dismiss(mode) : { success: true };
    if (!result.success) notify(result.error);
  };
  useEffect(() => { if (content.current) content.current.scrollTop = 0; }, [tab]);
  useEffect(() => { if (content.current) content.current.scrollTop = detail ? 0 : previousScroll.current; if (detail) content.current?.querySelector('.back-button')?.focus(); }, [detail?.seed?.seriesId]);
  useEffect(() => {
    const back = () => { if (!window.dispatchEvent(new CustomEvent('androiddownloadback', { cancelable: true }))) return true; if (tab === 'juguo' && !window.dispatchEvent(new CustomEvent('juguoback', { cancelable: true }))) return true; if (detail) { closeDetail(); return true; } if (tab === 'reservations') { setTab('library'); return true; } if (tab === 'actors') { navigate('search'); return true; } if (tab === 'search' && actorQuery) { navigate('actors'); return true; } if (tab !== 'discover') { setTab(tab === 'downloads' && !info.isTv ? 'about' : 'discover'); return true; } return false; };
    window.__androidBack = back;
    window.__androidOpenShareLink = value => {
      try { openShareLink(parseSharedLink(value)); }
      catch (error) { notify(errorText(error)); }
    };
    const keydown = (event) => { if (event.key !== 'Escape' && event.key !== 'Backspace') return; if (event.target?.matches('input,textarea')) return; if (back()) event.preventDefault(); };
    document.addEventListener('keydown', keydown);
    return () => {
      document.removeEventListener('keydown', keydown);
      if (window.__androidBack === back) delete window.__androidBack;
      delete window.__androidOpenShareLink;
    };
  }, [detail, tab, actorQuery, closeDetail, info.isTv, notify]);
  const navigation = info.isTv ? NAV : (androidPackage ? phoneOrder : ['discover', 'library', 'about'])
    .filter(id => id !== 'reservations' || reservationEnabled).map(id => PHONE_NAV.find(item => item.id === id));
  const navItems = juguoEnabled ? [navigation[0], { id: 'juguo', label: '剧果', Icon: Film }, ...navigation.slice(1)] : navigation;
  const currentTab = !info.isTv && ['search', 'actors'].includes(tab) ? 'discover'
    : tab === 'reservations' && !navigation.some(item => item.id === tab) ? (navigation.some(item => item.id === 'library') ? 'library' : 'about')
    : tab === 'downloads' && !navigation.some(item => item.id === tab) ? 'about' : tab;
  const searchInHeader = !info.isTv && !detail && tab === 'discover';
  const resumeRow = !miniPlayer.session && !info.isTv && !detail && tab !== 'discover' && library.history.find(row =>
    row.vid && row.positionMs > 0 && !isRetiredSeriesId(row.seriesId) && !completedEpisode(row));
  return <div data-appearance={colorScheme} className={`android-app ${info.isTv ? 'tv-layout' : 'phone-layout'}${polishUi ? ' android-ui-polish' : ''}`}>
    <nav className="app-nav" aria-label="主要导航"><div className="nav-brand"><span><Play size={21} /></span><strong>红果短剧</strong></div><div className="nav-items">{navItems.map(({ id, label, Icon }) => <button key={id} aria-current={!detail && currentTab === id ? 'page' : undefined} onClick={() => navigate(id)}><Icon size={22} /><span>{label === '我的追剧' ? <><span className="nav-word">我的</span><span className="nav-word">追剧</span></> : label}</span></button>)}</div>{info.isTv && <p className="nav-version">遥控器方向键选择<br />v{info.version || '—'}</p>}</nav>
    <div className="content-shell"><div className="phone-brand"><span><Play size={18} /></span>{searchInHeader ? <button type="button" className="home-search" onClick={() => navigate('search')}><Search size={18} /><span>搜索短剧名称</span></button>
      : <strong>红果短剧</strong>}{!detail && !searchInHeader && tab !== 'search' && <button className="brand-search" type="button" aria-label="搜索短剧" onClick={() => navigate('search')}><Search size={20} /></button>}</div>{infoError && <div className="environment-error" role="alert"><span>{infoError}</span><button onClick={loadInfo}>重试连接</button></div>}<main ref={content} className={`main-content${detail ? ' detail-open' : ''}`} id="main-content" data-page={detail ? 'detail' : tab}>
      {detail?.seed.upcoming && reservationEnabled
        ? <ReservedDetail series={detail.seed} reservations={reservations} Cover={DetailCover} onBack={closeDetail} onPlay={openPlayback} />
        : detail && <SeasonDetails key={detail.shareToken ? `${detail.seed.seriesId}-share-${detail.shareToken}` : detail.seed.seriesId} {...detail} library={library} onBack={closeDetail} onOpen={openDetail} onLibrary={replaceLibrary} notify={notify} isTv={!!info.isTv} polishUi={polishUi}
          reservations={reservationEnabled ? reservations : undefined}
          onReserveSeason={reservationEnabled ? seed => setDetail(parent => ({ seed, parent })) : undefined} />}
      <div className="page-slot" hidden={!!detail}>
        {resumeRow && <button className="resume-shortcut" type="button" onClick={() => openPlayback(resumeRow, resumeRow.vid)}>
          <Play size={19} /><span><strong>继续播放</strong><span>{resumeRow.title} · 第 {resumeRow.index} 集 · {timeText(resumeRow.positionMs)}</span></span>
          <ChevronRight size={18} />
        </button>}
        {tab === 'discover' && <Discover onOpen={openDetail} onPlay={openPlayback} onRecommend={openRecommendation} library={library} onSearch={info.isTv ? () => navigate('search') : undefined} onUpdates={() => navigate('about')} polishUi={polishUi} startSection={browseStart} />}
        {tab === 'juguo' && juguoEnabled && <JuguoPage api={juguoApi} PosterGrid={PosterGrid} Status={Status} />}
        {tab === 'search' && <SearchPage key={actorQuery || ''} onOpen={openDetail} onPlay={openPlayback}
          onShareLink={info.isTv ? undefined : openShareLink}
          initialActor={actorQuery} onBack={info.isTv ? undefined : () => navigate(actorQuery ? 'actors' : 'discover')}
          onActors={androidPackage && !info.isTv ? () => navigate('actors') : undefined}
          onBrowse={info.isTv ? undefined : section => navigate('discover', section)} />}
        {tab === 'actors' && <Actors Status={Status} onBack={() => navigate('search')} onSearch={name => navigate('search', name)} />}
        {tab === 'library' && <Library library={library} error={libraryError} busy={libraryBusy} onRetry={loadLibrary} onOpen={openDetail} onPlay={openPlayback} onAccount={() => { navigate('about'); setAccountFocus(value => value + 1); }} onReservations={reservationEnabled ? () => navigate('reservations') : undefined} onLibrary={replaceLibrary} notify={notify} startView={libraryStart} />}
        {tab === 'reservations' && reservationEnabled && <ReservationsPage reservations={reservations} onBack={() => navigate('library')} onOpen={openDetail} onPlay={openPlayback} />}
        {tab === 'downloads' && !detail && <Downloads notify={notify} onBack={info.isTv ? undefined : () => navigate('about')} />}
        {tab === 'about' && <About info={info} notify={notify} nativePhone={reservationEnabled} phoneOrder={phoneOrder} changePhoneOrder={changePhoneOrder} accountFocus={accountFocus} announcementsRef={announcements} juguoSettings={juguoApi && juguoSettings}
          appearance={appearance} setAppearance={setAppearance} onDownloads={info.isTv ? undefined : () => navigate('downloads')}
          onReservations={reservationEnabled ? () => navigate('reservations') : undefined} onHistory={() => navigate('library', 'history')} />}
      </div>
    </main><MiniPlayer {...miniPlayer} /></div>{notice && <div className="toast" role="status">{notice}</div>}
    {announcement && <AnnouncementDialog announcement={announcement} onClose={closeAnnouncement} />}
  </div>;
}
