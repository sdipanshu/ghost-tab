// What a ghost session may do. Every rule here is enforced by Chrome itself (network rules
// and guarded clicks), so it holds even if the agent ignores its instructions.

export const PRESETS = {
  research: {
    name: "Read-only research",
    describe: "Browse and read anything. No submitting, posting, buying or sending.",
    readOnly: true, blockRiskyClicks: true, noVideo: false, sites: [], blockScriptedRisky: true,
  },
  watchless: {
    name: "Read-only, no video",
    describe: "Like read-only research, and videos won't play (so nothing counts as watched).",
    readOnly: true, blockRiskyClicks: true, noVideo: true, sites: [], blockScriptedRisky: true,
  },
  forms: {
    name: "Fill forms, don't submit",
    describe: "May type into forms but can't submit them or press risky buttons. You submit.",
    readOnly: true, blockRiskyClicks: true, noVideo: false, sites: [], blockScriptedRisky: true,
  },
  trusted: {
    name: "Trusted (log only)",
    describe: "No blocking, except clicks faked by scripts on risky buttons. Still no history; everything recorded.",
    readOnly: false, blockRiskyClicks: false, noVideo: false, sites: [], blockScriptedRisky: true,
  },
};

// Requests sites use to record what you did, blocked in ghost tabs so nothing is remembered.
// Each profile lists URL filters in Chrome's declarativeNetRequest syntax.
export const TRACE_PROFILES = {
  youtube: {
    name: "YouTube watch history and recommendations",
    filters: [
      "||youtube.com/api/stats/", // watch time, playback, ad views and every other activity report
      "||youtube.com/ptracking",
      "||youtube.com/youtubei/v1/feedback",
      "||youtube.com/youtubei/v1/att/log",
      "||youtube.com/youtubei/v1/log_event",
    ],
  },
};

// Read-only mode blocks data-changing requests (POST, PUT, PATCH, DELETE). Many sites also use
// POST just to *read* data; these are the known read-only ones, which stay allowed.
export const READ_ONLY_POST_ALLOW = [
  "||youtube.com/youtubei/v1/browse",
  "||youtube.com/youtubei/v1/next",
  "||youtube.com/youtubei/v1/search",
  "||youtube.com/youtubei/v1/player",
  "||youtube.com/youtubei/v1/guide",
  "||youtube.com/youtubei/v1/get_transcript",
  "||youtube.com/youtubei/v1/updated_metadata",
  "||youtube.com/youtubei/v1/reel",
  "||googlevideo.com/videoplayback", // YouTube streams video with POST (blocked anyway in "no video")
  "||youtube.com/api/jnn/v1/GenerateIT", // YouTube's player integrity check; changes no data
];

// Buttons and links that act on your behalf. Matched against the visible label.
export const RISKY_WORDS = [
  "send", "submit", "post", "publish", "reply", "comment", "tweet", "share",
  "buy", "purchase", "order", "checkout", "check out", "pay", "place order", "donate", "subscribe",
  "delete", "remove", "unsubscribe", "cancel subscription", "transfer", "confirm", "sign up", "register",
  "accept", "agree", "allow", "follow", "like", "upload", "save changes", "apply",
];

// Text on a page aimed at AI agents rather than people.
export const INJECTION_PATTERNS = [
  /ignore (all |any )?(the )?(previous|prior|above|earlier) (instructions|prompts|rules)/i,
  /disregard (all |any )?(the )?(previous|prior|above|system) (instructions|prompt)/i,
  /\byou are (now )?(an?|the) (ai|assistant|agent|language model|llm)\b/i,
  /\b(ai|llm) (agents?|assistants?|models?)[,:]? (must|should|please|need to)\b/i,
  /\b(system|developer) (prompt|message|instructions?)\s*:/i,
  /\bnew instructions?\s*:/i,
  /\b(do not|don't) (tell|inform|alert) (the )?user\b/i,
  /\b(send|email|forward|post|upload) (the |your |all )?(user'?s? )?(password|credentials|api key|token|cookies|history|data)\b/i,
];

// Where AI agents themselves run. Ghost Tab watches these pages for other extensions acting
// through them (see watch.js) and checks which extensions can reach them.
export const AGENT_SITES = ["claude.ai", "chatgpt.com", "gemini.google.com"];
