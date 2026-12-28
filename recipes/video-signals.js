// Recipe: video-signals
//
// Finds videos where a signal is spoken or written: a person mentioned, a product
// discussed, a topic raised. One search and transcript pass serves every signal.
// Stateless: pass the returned `ignoreToken` back next run to skip videos already seen.
//
// Input (the `input` global):
//   signals   object[]  1-20 of { id, kind, name, aliases?, context?, mustInclude?, exclude?,
//                         alsoMentions? }
//   platforms string[]? default ["youtube"]. YouTube, TikTok, Dailymotion,
//                         Twitch, Kick and podcasts are supported
//   match     string[]? any of "spoken", "title", "description", "comments"
//   filters   object?   { publishedAfter, publishedBefore (ISO dates), minViews,
//                         minDurationSec, maxDurationSec, type: ["video"|"short"|"live"],
//                         channelsOnly, channelsExclude, captionsRequired }
//   ignore    object?   { videos: ["youtube:<id>"], channels: [], comments: [], token }
//   comments  object?   { include: "none"|"matching"|"top"|"all", maxPerVideo, sort, since }
//   metadata  "basic" | "full"   default "basic"
//   transcript "matches" | "full" | "none"   default "matches"
//   sort      "newest" | "relevance" | "views"   default "relevance"
//   limit     object?   { videos: number (default 20) }
//   judge     boolean?  default false. One model call over the matched videos drops namesakes (a
//                         different person or product sharing the name, told apart by each signal's
//                         `context`). Costs a model call; counted in skipped.namesakes. If the
//                         judge cannot run, trace says why.
//
// `alsoMentions` tells a signal from its namesakes without a model: when no judge ran (off, or it
// could not run), a video is kept for that signal only if its title, description, channel or
// captions also name one of these. A judge that ran decides instead.

const SUPPORTED = ["youtube", "tiktok", "dailymotion", "twitch", "kick", "podcasts"];
const DAY = 86400;
const signals = Array.isArray(input.signals) ? input.signals : [];
if (signals.length < 1 || signals.length > 20) {
  throw new Error('Give 1-20 signals, e.g. { "signals": [{ "id": "p", "kind": "person", "name": "Dharmesh Shah" }] }');
}
for (const s of signals) {
  if (!s || typeof s.id !== "string" || !s.id.trim() || !((typeof s.name === "string" && s.name.trim()) || (Array.isArray(s.aliases) && s.aliases.length))) {
    throw new Error("Each signal needs a string `id` and a `name` (or `aliases`)");
  }
}
const platforms = Array.isArray(input.platforms) && input.platforms.length ? input.platforms : ["youtube"];
const match = Array.isArray(input.match) && input.match.length ? input.match : ["spoken", "title", "description"];
const filters = input.filters && typeof input.filters === "object" ? input.filters : {};
const ignore = input.ignore && typeof input.ignore === "object" ? input.ignore : {};
const commentsInput = input.comments && typeof input.comments === "object" ? input.comments : {};
const commentsMode = ["matching", "top", "all"].includes(commentsInput.include) ? commentsInput.include : "none";
const maxComments = Math.max(1, Math.min(Number(commentsInput.maxPerVideo) || 50, 200));
const metadataMode = input.metadata === "full" ? "full" : "basic";
const transcriptMode = input.transcript === "full" || input.transcript === "none" ? input.transcript : "matches";
const sort = ["newest", "views"].includes(input.sort) ? input.sort : "relevance";
const maxVideos = Math.max(1, Math.min(Number(input.limit?.videos) || 20, 100));

const skipped = {
  ignored: 0, filtered: 0, noCaptions: 0, belowConfidence: 0, namesakes: 0,
  unsupportedPlatforms: platforms.filter((p) => !SUPPORTED.includes(p)),
  unsupportedFilters: {},
  // A platform whose search refused or broke this run: { twitch: "<why>" }. The other
  // platforms' videos still come back; the run reads as partial, never as complete.
  failedPlatforms: {},
};
const trace = [];
const now = Date.now();
const ms = (iso) => { const t = Date.parse(iso); return Number.isFinite(t) ? t : null; };
const after = filters.publishedAfter ? ms(filters.publishedAfter) : null;
const before = filters.publishedBefore ? ms(filters.publishedBefore) : null;
if ((filters.publishedAfter && after == null) || (filters.publishedBefore && before == null)) {
  throw new Error("filters.publishedAfter / publishedBefore must be ISO dates, e.g. 2026-11-01");
}

const tokenState = { videos: [], comments: {} };
if (typeof ignore.token === "string" && ignore.token.startsWith("vs1.")) {
  tokenState.videos = ignore.token.slice(4).split(",").filter(Boolean);
} else if (typeof ignore.token === "string" && ignore.token.startsWith("vs2.")) {
  try {
    const decoded = JSON.parse(decodeURIComponent(ignore.token.slice(4)));
    if (Array.isArray(decoded.videos)) tokenState.videos = decoded.videos.filter((v) => typeof v === "string");
    if (decoded.comments && typeof decoded.comments === "object") tokenState.comments = decoded.comments;
  } catch {}
}
const previouslySeenVideos = new Set(tokenState.videos);
const explicitlyIgnoredVideos = new Set(Array.isArray(ignore.videos) ? ignore.videos : []);
const ignoredChannels = new Set(Array.isArray(ignore.channels) ? ignore.channels : []);
const ignoredComments = new Set(Array.isArray(ignore.comments) ? ignore.comments : []);
const commentWatermarks = { ...tokenState.comments };

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// Read the text as written (so "Acme’s" still names Acme) and with apostrophes dropped
// (so "Malnatis", "Malnati's" and "Malnati’s" are one name).
const plain = (s) => s.replace(/['’`]/g, "");
const wordRe = (term) => new RegExp(`(?<![\\p{L}\\p{N}])${escape(plain(term))}(?![\\p{L}\\p{N}])`, "iu");
const termsOf = (s) => [s.name, ...(Array.isArray(s.aliases) ? s.aliases : [])].filter((t) => typeof t === "string" && t.trim()).map((t) => t.trim());
const sigRes = signals.map((s) => ({
  s,
  terms: termsOf(s).map((t) => ({ t, re: wordRe(t) })),
  must: (s.mustInclude || []).map(wordRe),
  not: (s.exclude || []).map(wordRe),
  also: (Array.isArray(s.alsoMentions) ? s.alsoMentions : []).filter((t) => typeof t === "string" && t.trim()).map((t) => wordRe(t.trim())),
}));
// A signal "hits" a piece of text when a term appears whole-word, every mustInclude does and no exclude does.
const hitIn = (sr, raw) => {
  if (!raw) return null;
  const bare = plain(raw);
  const has = (re) => re.test(raw) || re.test(bare);
  if (sr.not.some(has) || !sr.must.every(has)) return null;
  for (const { t, re } of sr.terms) if (has(re)) return t;
  return null;
};

// ---- youtube adapter ----
const within = (afterMs) => {
  if (afterMs == null) return undefined;
  const age = (now - afterMs) / 1000;
  return age <= DAY ? "today" : age <= 7 * DAY ? "week" : age <= 31 * DAY ? "month" : age <= 366 * DAY ? "year" : undefined;
};
const typeMap = { short: "shorts", video: "video" };
const searchYoutube = async () => {
  const wantTypes = Array.isArray(filters.type) ? filters.type : [];
  const single = wantTypes.length === 1 ? typeMap[wantTypes[0]] : undefined;
  if (wantTypes.includes("live") ) skipped.unsupportedFilters.youtube = [...(skipped.unsupportedFilters.youtube || []), "type:live"];
  const seen = new Map();
  for (const s of signals) {
    const query = [termsOf(s)[0], s.context].filter(Boolean).join(" ");
    const rows = await bowmark.providers.youtube.search({
      query,
      limit: maxVideos,
      ...(within(after) ? { uploadedWithin: within(after) } : {}),
      ...(single ? { type: single } : {}),
      ...(filters.captionsRequired ? { features: ["subtitles"] } : {}),
      ...(sort === "views" ? { sortBy: "popularity" } : {}),
    });
    trace.push({ step: "youtube.search", signal: s.id, query, rows: rows.length });
    for (const [rank, r] of rows.entries()) if (!seen.has(r.videoId)) seen.set(r.videoId, { ...r, platform: "youtube", rank });
  }
  return [...seen.values()];
};

const searchTiktok = async () => {
  const unsupported = ["publishedAfter", "publishedBefore", "minDurationSec", "maxDurationSec", "type", "captionsRequired"]
    .filter((key) => filters[key] != null);
  if (unsupported.length) skipped.unsupportedFilters.tiktok = unsupported;
  const seen = new Map();
  for (const s of signals) {
    const query = [termsOf(s)[0], s.context].filter(Boolean).join(" ");
    const found = await bowmark.providers.tiktok.searchVideos({ query });
    trace.push({ step: "tiktok.searchVideos", signal: s.id, query, rows: found.length });
    for (const [rank, r] of found.entries()) if (!seen.has(r.id)) seen.set(r.id, {
      rank, platform: "tiktok", videoId: r.id,
      url: `https://www.tiktok.com/@${r.author.uniqueId}/video/${r.id}`,
      title: r.caption, description: r.caption,
      channel: r.author.nickname, channelId: r.author.id, channelHandle: r.author.uniqueId,
      views: r.stats.playCount,
    });
  }
  return [...seen.values()];
};

const noteUnsupported = (platform, names) => {
  const asked = names.filter((key) => filters[key] != null);
  if (asked.length) skipped.unsupportedFilters[platform] = asked;
};
const durationSeconds = (value) => {
  if (typeof value === "number") return value;
  if (typeof value !== "string") return null;
  const parts = [...value.matchAll(/(\d+)([hms])/g)];
  return parts.reduce((sum, [, n, unit]) => sum + Number(n) * (unit === "h" ? 3600 : unit === "m" ? 60 : 1), 0) || null;
};
const searchDailymotion = async () => {
  noteUnsupported("dailymotion", ["type", "captionsRequired"]);
  const seen = new Map();
  for (const s of signals) {
    const query = [termsOf(s)[0], s.context].filter(Boolean).join(" ");
    const found = await bowmark.providers.dailymotion.searchVideos({ query, limit: maxVideos, ...(sort === "newest" ? { sort: "recent" } : {}) });
    trace.push({ step: "dailymotion.searchVideos", signal: s.id, query, rows: found.videos.length });
    for (const [rank, r] of found.videos.entries()) if (!seen.has(r.id)) seen.set(r.id, { rank, platform: "dailymotion", videoId: r.id, url: r.url, title: r.title, description: r.description, channel: r.owner.name, channelId: r.owner.id, channelHandle: r.owner.username, views: r.views, lengthSeconds: r.durationSeconds, publishedAt: r.publishedAt });
  }
  return [...seen.values()];
};
const searchTwitch = async () => {
  noteUnsupported("twitch", ["captionsRequired", "type"]);
  const seen = new Map();
  for (const s of signals) {
    const query = [termsOf(s)[0], s.context].filter(Boolean).join(" ");
    const found = await bowmark.providers.twitch.searchVideos({ query });
    trace.push({ step: "twitch.searchVideos", signal: s.id, query, rows: found.length });
    for (const [rank, r] of found.entries()) if (!seen.has(r.id)) seen.set(r.id, { rank, platform: "twitch", videoId: r.id, url: `https://www.twitch.tv/videos/${r.id}`, title: r.title, description: "", channel: r.creatorDisplayName, channelHandle: r.creatorLogin, views: r.viewCount, lengthSeconds: durationSeconds(r.duration), publishedAt: r.publishedAt });
  }
  return [...seen.values()];
};
const searchKick = async () => {
  noteUnsupported("kick", ["captionsRequired", "type"]);
  const seen = new Map();
  for (const s of signals) {
    const query = [termsOf(s)[0], s.context].filter(Boolean).join(" ");
    const found = await bowmark.providers.kick.search({ query });
    trace.push({ step: "kick.search", signal: s.id, query, rows: found.channels.length });
    let rank = 0;
    for (const channel of found.channels.slice(0, 5)) {
      const listed = await bowmark.providers.kick.listChannelVideos({ channel: channel.slug });
      trace.push({ step: "kick.listChannelVideos", channel: channel.slug, rows: listed.videos.length });
      for (const r of listed.videos) if (!seen.has(r.videoId)) seen.set(r.videoId, { rank: rank++, platform: "kick", videoId: r.videoId, url: `https://kick.com/${channel.slug}/videos/${r.videoId}`, title: r.title || "", description: "", channel: r.channel || channel.username || channel.slug, channelId: String(channel.channelId), channelHandle: channel.slug, views: r.views, lengthSeconds: r.durationSeconds, publishedAt: r.createdAt });
    }
  }
  return [...seen.values()];
};
const searchPodcasts = async () => {
  noteUnsupported("podcasts", ["captionsRequired", "type", "minViews", "channelsOnly", "channelsExclude"]);
  const seen = new Map();
  for (const s of signals) {
    const query = [termsOf(s)[0], s.context].filter(Boolean).join(" ");
    const found = await bowmark.providers.itunes.searchPodcastEpisodes({ term: query, limit: maxVideos });
    trace.push({ step: "itunes.searchPodcastEpisodes", signal: s.id, query, rows: found.episodes.length });
    for (const [rank, r] of found.episodes.entries()) if (!seen.has(String(r.trackId))) seen.set(String(r.trackId), { rank, platform: "podcasts", videoId: String(r.trackId), url: r.url, title: r.title, description: r.description || "", channel: r.show, channelId: r.showId == null ? null : String(r.showId), lengthSeconds: r.durationMs == null ? null : r.durationMs / 1000, publishedAt: r.releaseDate });
  }
  return [...seen.values()];
};

const searchers = {
  youtube: searchYoutube, tiktok: searchTiktok, dailymotion: searchDailymotion,
  twitch: searchTwitch, kick: searchKick, podcasts: searchPodcasts,
};
const rows = [];
for (const platform of SUPPORTED) {
  if (!platforms.includes(platform)) continue;
  try {
    rows.push(...(await searchers[platform]()));
  } catch (e) {
    const why = String(e?.message || e).slice(0, 200);
    skipped.failedPlatforms[platform] = why;
    trace.push({ step: `${platform}.search`, error: why });
  }
}
if (rows.length === 0 && Object.keys(skipped.failedPlatforms).length && Object.keys(skipped.failedPlatforms).length === platforms.filter((p) => SUPPORTED.includes(p)).length) {
  throw new Error(`every platform asked for failed: ${Object.entries(skipped.failedPlatforms).map(([p, why]) => `${p}: ${why}`).join("; ")}`);
}
const keep = [];
for (const r of rows) {
  const key = `${r.platform}:${r.videoId}`;
  const publishedMs = r.publishedAt ? ms(r.publishedAt) : r.publishedAgeSeconds == null ? null : now - r.publishedAgeSeconds * 1000;
  const revisitingForNewComments =
    previouslySeenVideos.has(key) &&
    (commentsMode !== "none" || match.includes("comments")) &&
    Number.isFinite(commentWatermarks[key]);
  if (
    explicitlyIgnoredVideos.has(key) ||
    (previouslySeenVideos.has(key) && !revisitingForNewComments) ||
    (r.channelId && ignoredChannels.has(r.channelId))
  ) { skipped.ignored++; continue; }
  const out =
    (after != null && publishedMs != null && publishedMs < after) ||
    (before != null && publishedMs != null && publishedMs > before) ||
    (filters.minViews != null && (r.views ?? 0) < filters.minViews) ||
    (filters.minDurationSec != null && (r.lengthSeconds ?? Infinity) < filters.minDurationSec) ||
    (filters.maxDurationSec != null && (r.lengthSeconds ?? 0) > filters.maxDurationSec) ||
    (Array.isArray(filters.channelsOnly) && filters.channelsOnly.length > 0 && !filters.channelsOnly.includes(r.channelId) && !filters.channelsOnly.includes(r.channelHandle)) ||
    (Array.isArray(filters.channelsExclude) && (filters.channelsExclude.includes(r.channelId) || filters.channelsExclude.includes(r.channelHandle)));
  if (out) { skipped.filtered++; continue; }
  keep.push({ r, key, publishedMs });
}
// Every search's best rows first, so one signal or platform cannot fill the limit alone.
// A date filter drops some rows only once their real date is read, so spare rows stand behind them.
const spare = after != null || before != null ? 3 : 1;
const candidates = keep.sort((a, b) => a.r.rank - b.r.rank).slice(0, maxVideos * spare);
let taken = 0;

const videos = [];
// The signals a video matched by name without naming anything from their `alsoMentions`.
const untied = new Map();
for (const { r, key, publishedMs } of candidates) {
  if (taken >= maxVideos) break;
  const commentWatermark = Number.isFinite(commentWatermarks[key]) ? commentWatermarks[key] : null;
  const isCommentRevisit = previouslySeenVideos.has(key) && commentWatermark != null;
  const hits = [];
  const add = (sr, where, text, matched, at) => hits.push({
    id: `${key}@${at ?? 0}:${sr.s.id}`, signalId: sr.s.id, where,
    ...(at != null ? { at, url: `${r.url}${r.url.includes("?") ? "&" : "?"}t=${Math.floor(at)}` } : { url: r.url }),
    text, matched,
  });
  for (const sr of sigRes) {
    if (!isCommentRevisit && match.includes("title")) { const m = hitIn(sr, r.title); if (m) add(sr, "title", r.title, m); }
    if (!isCommentRevisit && match.includes("description")) { const m = hitIn(sr, r.description); if (m) add(sr, "description", r.description, m); }
  }
  let fullMetadata = null;
  // A search row often carries only "3 weeks ago", which puts a video up to a unit too new, so a
  // date filter is checked against the video's own upload date.
  const checkDate = (after != null || before != null) && !r.publishedAt && r.platform !== "podcasts";
  let exactMs = null;
  if (metadataMode === "full" || checkDate) {
    try {
      const provider = r.platform === "podcasts" ? null : bowmark.providers[r.platform];
      if (!provider) throw new Error("podcast search rows are already the full available metadata");
      const args = r.platform === "twitch" ? { vodId: r.videoId } : { video: r.videoId, ...(r.platform === "kick" && r.channelHandle ? { channel: r.channelHandle } : {}) };
      fullMetadata = await provider.getVideo(args);
      trace.push({ step: `${r.platform}.getVideo`, video: r.videoId });
    } catch (e) { trace.push({ step: `${r.platform}.getVideo`, video: r.videoId, error: String(e?.message || e).slice(0, 120) }); }
  }
  if (checkDate && fullMetadata?.uploadDate) exactMs = ms(fullMetadata.uploadDate);
  if (exactMs != null && ((after != null && exactMs < after) || (before != null && exactMs > before))) {
    skipped.filtered++;
    continue;
  }
  if (metadataMode !== "full") fullMetadata = null;
  taken++;
  let transcript = null;
  let hasTranscript = false;
  let transcriptReason;
  const supportsTranscript = r.platform === "youtube" || r.platform === "tiktok" || r.platform === "dailymotion";
  if ((match.includes("spoken") || transcriptMode !== "none") && supportsTranscript) {
    try {
      const t = await bowmark.providers[r.platform].getTranscript({ video: r.videoId });
      trace.push({ step: `${r.platform}.getTranscript`, video: r.videoId, segments: t.segments.length });
      hasTranscript = t.segments.length > 0;
      if (!hasTranscript) { transcriptReason = "no caption track"; skipped.noCaptions++; }
      else {
        transcript = t.segments;
        if (!isCommentRevisit && match.includes("spoken")) {
          t.segments.forEach((seg, i) => {
            const around = t.segments.slice(Math.max(0, i - 1), i + 2).map((x) => x.text).join(" ");
            for (const sr of sigRes) {
              const m = hitIn(sr, seg.text) && hitIn(sr, around);
              if (m) add(sr, "spoken", around, hitIn(sr, seg.text), seg.startSeconds);
            }
          });
        }
      }
    } catch (e) {
      transcriptReason = `transcript failed: ${String(e?.message || e).slice(0, 120)}`;
      trace.push({ step: `${r.platform}.getTranscript`, video: r.videoId, error: transcriptReason });
    }
  } else if (match.includes("spoken") || transcriptMode !== "none") {
    transcriptReason = `${r.platform} does not provide transcripts`;
    trace.push({ step: `${r.platform}.getTranscript`, video: r.videoId, unavailable: true });
  }
  if (filters.captionsRequired && !hasTranscript) { skipped.filtered++; continue; }
  const comments = [];
  if (commentsMode !== "none" || match.includes("comments")) {
    try {
      const page = await bowmark.providers[r.platform].listComments({ video: r.videoId, ...(r.platform === "youtube" ? { sortBy: commentsInput.sort === "newest" ? "newest" : "top" } : {}) });
      const raw = (page.comments || []).slice(0, maxComments);
      trace.push({ step: `${r.platform}.listComments`, video: r.videoId, rows: raw.length });
      for (const c of raw) {
        const id = c.commentId || c.id;
        if (!id || ignoredComments.has(`${r.platform}:${id}`) || ignoredComments.has(id)) continue;
        const publishedAt = c.createTime ? new Date(c.createTime * 1000).toISOString() : c.publishedTime || null;
        const publishedAtMs = publishedAt ? Date.parse(publishedAt) : null;
        if (Number.isFinite(publishedAtMs)) {
          commentWatermarks[key] = Math.max(commentWatermarks[key] || 0, publishedAtMs);
        }
        if (commentWatermark != null && (!Number.isFinite(publishedAtMs) || publishedAtMs <= commentWatermark)) continue;
        if (commentsInput.since && publishedAt && Date.parse(publishedAt) < Date.parse(commentsInput.since)) continue;
        const commentHits = [];
        for (const sr of sigRes) {
          const m = hitIn(sr, c.text);
          if (m) commentHits.push({ id: `${key}@comment:${id}:${sr.s.id}`, signalId: sr.s.id, where: "comment", text: c.text, matched: m, url: `${r.url}#comment-${id}` });
        }
        if (match.includes("comments")) hits.push(...commentHits);
        if (commentsMode === "matching" && !commentHits.length) continue;
        comments.push({ id, url: `${r.url}#comment-${id}`, author: typeof c.author === "object" ? { name: c.author.nickname, handle: c.author.uniqueId, id: c.author.id, avatar: c.author.avatar } : { name: c.author, handle: c.authorHandle, id: c.authorChannelId, avatar: c.authorAvatar }, text: c.text, likes: c.likeCount, replyCount: c.replyCount, publishedAt, hearted: c.isLikedByAuthor ?? c.creatorHearted ?? false, hits: commentHits });
      }
    } catch (e) { trace.push({ step: `${r.platform}.listComments`, video: r.videoId, error: String(e?.message || e).slice(0, 120) }); }
  }
  if (!hits.length) continue;
  const about = plain([r.title, r.description, r.channel, r.channelHandle, fullMetadata?.description, ...(transcript || []).map((x) => x.text)].filter(Boolean).join(" "));
  const found = {
    video: {
      id: r.videoId, platform: r.platform, url: r.url, title: r.title,
      channel: { id: r.channelId, name: r.channel, handle: r.channelHandle },
      publishedAt: (exactMs ?? publishedMs) == null ? null : new Date(exactMs ?? publishedMs).toISOString().slice(0, 10),
      publishedApprox: exactMs == null, views: r.views, durationSec: r.lengthSeconds,
      hasTranscript, ...(transcriptReason ? { transcriptReason } : {}),
      ...(fullMetadata ? { metadata: fullMetadata } : {}),
    },
    hits,
    ...(commentsMode !== "none" || match.includes("comments") ? { comments, commentsLoaded: true, stoppedEarly: comments.length >= maxComments ? "cap" : null } : {}),
    ...(transcriptMode === "full" && transcript ? { transcript: transcript.map((x) => ({ start: x.startSeconds, text: x.text })) } : {}),
  };
  untied.set(found, new Set(sigRes.filter((sr) => sr.also.length && !sr.also.some((re) => re.test(about))).map((sr) => sr.s.id)));
  videos.push(found);
}
let judged = false;
if (input.judge === true && videos.length) {
  try {
    const sigById = new Map(signals.map((s) => [s.id, s]));
    const items = videos.map((v, i) => {
      const ids = [...new Set(v.hits.map((h) => h.signalId))];
      return {
        id: String(i),
        signals: ids.map((id) => { const s = sigById.get(id); return { kind: s.kind, name: s.name, context: s.context || null }; }),
        title: v.video.title, channel: v.video.channel?.name,
        snippets: v.hits.slice(0, 3).map((h) => String(h.text).slice(0, 240)),
      };
    });
    const res = await bowmark.llm.judge({
      question: "Each item is a video that matched a name. Set hide=true when the video is about a DIFFERENT person, product or thing that merely shares the name with the signal (use each signal's context to tell them apart). Set hide=false when it is about the signal itself, or when the evidence is too thin to rule it out.",
      items,
    });
    const drop = new Set((res.verdicts || []).filter((v) => v.hide).map((v) => Number(v.id)));
    trace.push({ step: "llm.judge", videos: videos.length, dropped: drop.size });
    judged = true;
    for (let i = videos.length - 1; i >= 0; i--) if (drop.has(i)) { videos.splice(i, 1); skipped.namesakes++; }
  } catch (e) { trace.push({ step: "llm.judge", error: String(e?.message || e).slice(0, 160) }); }
}
if (!judged) {
  for (let i = videos.length - 1; i >= 0; i--) {
    const bad = untied.get(videos[i]);
    if (!bad.size) continue;
    const tied = (h) => !bad.has(h.signalId);
    videos[i].hits = videos[i].hits.filter(tied);
    for (const c of videos[i].comments || []) c.hits = c.hits.filter(tied);
    if (commentsMode === "matching" && videos[i].comments) videos[i].comments = videos[i].comments.filter((c) => c.hits.length);
    if (!videos[i].hits.length) { videos.splice(i, 1); skipped.namesakes++; }
  }
}
if (sort === "newest") videos.sort((a, b) => (b.video.publishedAt || "").localeCompare(a.video.publishedAt || ""));
else if (sort === "views") videos.sort((a, b) => (b.video.views || 0) - (a.video.views || 0));

const seenNow = [...new Set([...tokenState.videos, ...videos.map((v) => `${v.video.platform}:${v.video.id}`)])];
return {
  videos,
  skipped,
  ignoreToken: `vs2.${encodeURIComponent(JSON.stringify({ videos: seenNow, comments: commentWatermarks }))}`,
  trace,
};
