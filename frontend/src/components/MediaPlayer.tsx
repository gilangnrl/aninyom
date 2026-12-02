import React, { useEffect, useRef, useState, useCallback } from "react";
import Hls from "hls.js";
import {
  Play, Pause, Volume2, VolumeX, Maximize, Minimize,
  SkipForward, SkipBack, RotateCcw, RotateCw, Settings, Captions,
  X, Check, Sparkles, ChevronRight, ChevronsLeft, ChevronsRight, ListVideo, CheckCircle2, Clock, Info
} from "lucide-react";
import { AnimeItem, Episode, StreamData, SubtitleTrack, WatchHistoryItem } from "../types";
import { TranslationSchema } from "../i18n";
import { api, toApiUrl } from "../api";

interface MediaPlayerProps {
  anime: AnimeItem;
  episodeNumber: number;
  episodeId: string;
  episodesList: Episode[];
  onClose: () => void;
  onOpenDetails: () => void;
  onSelectEpisode: (epNum: number, epId: string) => void;
  lang: "en" | "id";
  t: TranslationSchema;
}

interface ParsedCue {
  start: number;
  end: number;
  idText?: string;
  enText?: string;
  text: string;
}

function readLocal(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeLocal(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Storage can be unavailable (private mode); preference just won't persist.
  }
}

const SUBTITLE_PREF_KEY = "aninyom:subtitle-mode";
const QUALITY_PREF_KEY = "aninyom:video-quality";

function subtitleTrackAvailable(tracks: SubtitleTrack[], lang: string): boolean {
  return tracks.some((track) => track.lang === lang && Boolean(track.url));
}

function resolveSubtitlePreference(tracks: SubtitleTrack[]): string {
  const saved = readLocal(SUBTITLE_PREF_KEY);
  if (saved === "off") return "off";
  if (saved && subtitleTrackAvailable(tracks, saved)) return saved;

  const fallback =
    tracks.find((track) => track.lang === "dual" && track.url) ||
    tracks.find((track) => track.lang === "id" && track.url) ||
    tracks.find((track) => track.lang === "en" && track.url);
  return fallback?.lang || "off";
}

function applySavedQualityPreference(
  hls: Hls,
  levels: { id: number; height: number; bitrate: number }[]
): number {
  const saved = readLocal(QUALITY_PREF_KEY);
  if (!saved || saved === "auto") {
    hls.currentLevel = -1;
    return -1;
  }

  const targetHeight = Number(saved);
  if (!Number.isFinite(targetHeight) || targetHeight <= 0) {
    hls.currentLevel = -1;
    return -1;
  }

  let match = levels.find((level) => level.height === targetHeight);
  if (!match) {
    match = levels
      .filter((level) => level.height <= targetHeight)
      .sort((a, b) => b.height - a.height)[0];
  }
  if (!match && levels.length > 0) {
    match = [...levels].sort((a, b) => b.height - a.height)[0];
  }

  if (match) {
    hls.currentLevel = match.id;
    return match.id;
  }

  hls.currentLevel = -1;
  return -1;
}

/**
 * Manifest audio renditions are named by the provider ("Japanese", "English",
 * ...). Spell out which rendition is the dub so the choice is unambiguous.
 */
function audioRenditionLabel(track: { name: string; lang: string }, total: number): string {
  const base = track.name || track.lang || "Audio";
  if (total < 2) return base;
  const key = `${track.lang || ""} ${track.name || ""}`.toLowerCase();
  if (/\ben(g|glish)?\b/.test(key)) return `${base} (Dub)`;
  if (/\bja(p|panese)?\b/.test(key)) return `${base} (Sub)`;
  return base;
}

function decodeHtmlEntities(str: string): string {
  if (!str) return "";
  const txt = document.createElement("textarea");
  txt.innerHTML = str;
  return txt.value;
}

function parseVttTimeString(timeStr: string): number {
  const parts = timeStr.trim().split(":");
  let s = 0;
  if (parts.length === 3) {
    s = parseFloat(parts[0]) * 3600 + parseFloat(parts[1]) * 60 + parseFloat(parts[2]);
  } else if (parts.length === 2) {
    s = parseFloat(parts[0]) * 60 + parseFloat(parts[1]);
  }
  return s;
}

function parseVttCues(vttText: string): ParsedCue[] {
  const cues: ParsedCue[] = [];
  const lines = vttText.replace(/\r\n/g, "\n").split("\n");
  const timingRegex = /((?:\d{2}:)?\d{2}:\d{2}[\.,]\d{3})\s*-->\s*((?:\d{2}:)?\d{2}:\d{2}[\.,]\d{3})/;

  let start = -1;
  let end = -1;
  let textLines: string[] = [];

  const flush = () => {
    if (start >= 0 && end > start && textLines.length > 0) {
      const fullText = textLines.join("\n");
      const idMatch = fullText.match(/<c\.id>(.*?)<\/c\.id>/s);
      const enMatch = fullText.match(/<c\.en>(.*?)<\/c\.en>/s);
      const idText = idMatch ? decodeHtmlEntities(idMatch[1].trim()) : undefined;
      const enText = enMatch ? decodeHtmlEntities(enMatch[1].trim()) : undefined;
      const plainText = decodeHtmlEntities(fullText.replace(/<[^>]+>/g, "").trim());

      // A cue with no text in any form carries nothing to display.
      if (idText || enText || plainText) {
        cues.push({ start, end, idText, enText, text: plainText });
      }
    }
    start = -1;
    end = -1;
    textLines = [];
  };

  for (const line of lines) {
    const s = line.trim();
    if (!s) {
      flush();
      continue;
    }
    const match = s.match(timingRegex);
    if (match) {
      flush();
      start = parseVttTimeString(match[1].replace(",", "."));
      end = parseVttTimeString(match[2].replace(",", "."));
      continue;
    }
    if (start >= 0 && !s.startsWith("WEBVTT") && !s.startsWith("NOTE")) {
      textLines.push(s);
    }
  }
  flush();
  return cues;
}

type WebkitDocument = Document & {
  webkitFullscreenElement?: Element | null;
  webkitExitFullscreen?: () => void;
};
type WebkitElement = HTMLDivElement & { webkitRequestFullscreen?: () => void };
type WebkitVideo = HTMLVideoElement & { webkitEnterFullscreen?: () => void };
type LockableOrientation = ScreenOrientation & { lock?: (orientation: "landscape") => Promise<void> };

export const MediaPlayer: React.FC<MediaPlayerProps> = ({
  anime,
  episodeNumber,
  episodeId,
  episodesList,
  onClose,
  onOpenDetails,
  onSelectEpisode,
  lang,
  t,
}) => {
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const hlsRef = useRef<Hls | null>(null);

  // Stream state
  const [streamData, setStreamData] = useState<StreamData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Playback state
  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [buffered, setBuffered] = useState(0);

  // YouTube-style action flashes: center play/pause icon, side seek ± pill.
  const [centerFlash, setCenterFlash] = useState<{ kind: "play" | "pause"; key: number } | null>(null);
  const [seekFlash, setSeekFlash] = useState<{ dir: -1 | 1; amount: number; key: number } | null>(null);
  const flashKeyRef = useRef(0);
  const centerFlashTimeoutRef = useRef<number | null>(null);
  const seekFlashTimeoutRef = useRef<number | null>(null);
  const singleTapTimeoutRef = useRef<number | null>(null);
  const lastTapRef = useRef<{ at: number; side: -1 | 0 | 1 } | null>(null);
  const lastPointerTypeRef = useRef("mouse");

  // HUD & controls
  const [showControls, setShowControls] = useState(true);
  const [showSettingsMenu, setShowSettingsMenu] = useState(false);
  const [showSubMenu, setShowSubMenu] = useState(false);
  const [ambientGlow, setAmbientGlow] = useState(true);

  // Netflix-style Episode Navigation
  const [showEpisodesDrawer, setShowEpisodesDrawer] = useState(false);
  const [historyList, setHistoryList] = useState<WatchHistoryItem[]>([]);
  const [dismissNextPrompt, setDismissNextPrompt] = useState(false);
  const activeEpRef = useRef<HTMLButtonElement>(null);

  // Quality & Subtitles
  const [qualityLevels, setQualityLevels] = useState<{ id: number; height: number; bitrate: number }[]>([]);
  const [currentQuality, setCurrentQuality] = useState<number>(-1); // -1 = Auto
  const [subTracks, setSubTracks] = useState<SubtitleTrack[]>([]);
  const [selectedSub, setSelectedSub] = useState<string>(
    () => readLocal(SUBTITLE_PREF_KEY) || "dual"
  );
  const [activeCues, setActiveCues] = useState<ParsedCue[]>([]);
  const [currentActiveCue, setCurrentActiveCue] = useState<ParsedCue | null>(null);
  const [subtitleError, setSubtitleError] = useState<string | null>(null);
  const hasSubtitleTrack = (language: string) =>
    subTracks.some((track) => track.lang === language && Boolean(track.url));

  // Audio selection (manifest renditions or provider audio modes)
  const [streamMode, setStreamMode] = useState<"sub" | "dub">(() =>
    readLocal("aninyom:audio-mode") === "dub" ? "dub" : "sub"
  );
  const [manifestAudio, setManifestAudio] = useState<{ name: string; lang: string }[]>([]);
  const [selectedAudioTrack, setSelectedAudioTrack] = useState<number>(0);
  const resumeTimeRef = useRef<number>(0);

  // Auto skip state
  const [autoSkipIntro, setAutoSkipIntro] = useState(false);

  // Load Watch History for Episode Drawer indicators
  useEffect(() => {
    api.getHistory().then(setHistoryList).catch(() => {});
  }, [anime.anilist_id, episodeNumber]);

  // Reset dismissed prompt on episode change
  useEffect(() => {
    setDismissNextPrompt(false);
  }, [episodeId]);

  // Scroll current episode into view when episode drawer opens
  useEffect(() => {
    if (showEpisodesDrawer && activeEpRef.current) {
      const behavior = window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
      activeEpRef.current.scrollIntoView({ behavior, block: "center" });
    }
  }, [showEpisodesDrawer]);

  // 1. Fetch Stream Metadata
  useEffect(() => {
    let isMounted = true;
    setLoading(true);
    setError(null);
    setSubtitleError(null);
    setActiveCues([]);
    setCurrentActiveCue(null);

    api.getStreamData(episodeId, streamMode, {
      title: anime.title_romaji || anime.title_english,
      titleAlt: anime.title_english,
      episode: episodeNumber,
      anilistId: anime.anilist_id,
    })
      .then((data) => {
        if (!isMounted) return;

        // The backend falls back to sub when the requested audio mode is not
        // available; reflect that instead of showing a stale selection.
        if (
          streamMode === "dub" &&
          Array.isArray(data.available_modes) &&
          data.available_modes.length > 0 &&
          !data.available_modes.includes("dub")
        ) {
          setStreamMode("sub");
          return;
        }

        setStreamData(data);
        const tracks = data.tracks || [];
        setSubTracks(tracks);

        setSelectedSub(resolveSubtitlePreference(tracks));
      })
      .catch((err) => {
        if (!isMounted) return;
        setError(err.message || "Failed to load stream");
        // A failed audio-mode switch should not leave the selector claiming a
        // mode that is not playing.
        if (streamMode !== "sub") setStreamMode("sub");
      })
      .finally(() => {
        if (isMounted) setLoading(false);
      });

    return () => {
      isMounted = false;
    };
  }, [episodeId, streamMode, anime.title_romaji, anime.title_english, anime.anilist_id, episodeNumber]);

  // 2. Initialize HLS Player
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !streamData?.proxied_url) return;

    if (hlsRef.current) {
      hlsRef.current.destroy();
      hlsRef.current = null;
    }

    if (Hls.isSupported()) {
      const hls = new Hls({
        enableWorker: true,
        lowLatencyMode: false,
        backBufferLength: 90,
      });
      hlsRef.current = hls;

      hls.loadSource(toApiUrl(streamData.proxied_url));
      hls.attachMedia(video);

      hls.on(Hls.Events.MANIFEST_PARSED, (_, data) => {
        const levels = data.levels.map((lvl, index) => ({
          id: index,
          height: lvl.height,
          bitrate: lvl.bitrate,
        }));
        setQualityLevels(levels);
        setCurrentQuality(applySavedQualityPreference(hls, levels));

        // Audio renditions declared by EXT-X-MEDIA (provider-agnostic).
        const audio = (hls.audioTracks || []).map((track) => ({
          name: track.name || track.lang || "Audio",
          lang: track.lang || "",
        }));
        setManifestAudio(audio);
        if (audio.length > 1) {
          const saved = Number(readLocal("aninyom:audio-track") ?? "-1");
          const index = saved >= 0 && saved < audio.length ? saved : Math.max(hls.audioTrack, 0);
          hls.audioTrack = index;
          setSelectedAudioTrack(index);
        }

        // Prefer an explicit resume point from an audio-mode switch.
        if (resumeTimeRef.current > 0) {
          video.currentTime = resumeTimeRef.current;
          resumeTimeRef.current = 0;
        } else {
          // Resume playback if history exists
          api.getHistory().then((history) => {
            const item = history.find(
              (h) => h.anilist_id === anime.anilist_id && h.episode_number === episodeNumber
            );
            if (item && item.progress_seconds > 10 && item.progress_seconds < item.total_seconds - 30) {
              video.currentTime = item.progress_seconds;
            }
          }).catch(() => {});
        }

        video.play().catch(() => setPlaying(false));
      });

      hls.on(Hls.Events.LEVEL_SWITCHED, (_, data) => {
        setCurrentQuality(data.level);
      });

      hls.on(Hls.Events.ERROR, (_, data) => {
        if (data.fatal) {
          switch (data.type) {
            case Hls.ErrorTypes.NETWORK_ERROR:
              hls.startLoad();
              break;
            case Hls.ErrorTypes.MEDIA_ERROR:
              hls.recoverMediaError();
              break;
            default:
              hls.destroy();
              break;
          }
        }
      });
    } else if (video.canPlayType("application/vnd.apple.mpegurl")) {
      video.src = toApiUrl(streamData.proxied_url);
      video.play().catch(() => setPlaying(false));
    }

    return () => {
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
    };
  }, [streamData, episodeNumber, anime.anilist_id]);

  // 3. Load & Parse Subtitle Track
  useEffect(() => {
    const controller = new AbortController();
    setActiveCues([]);
    setCurrentActiveCue(null);
    setSubtitleError(null);

    if (selectedSub === "off") return () => controller.abort();

    const track = subTracks.find((t) => t.lang === selectedSub && t.url);
    if (!track) {
      const missingLanguage = selectedSub === "en" ? "English" : selectedSub === "en-ai" ? "AI English" : "Selected";
      setSubtitleError(`${missingLanguage} subtitles are not available for this episode.`);
      return () => controller.abort();
    }

    fetch(toApiUrl(track.url), { signal: controller.signal })
      .then((res) => {
        if (!res.ok) throw new Error(`Subtitle request failed (${res.status})`);
        return res.text();
      })
      .then((vttText) => {
        const cues = parseVttCues(vttText);
        if (cues.length === 0) throw new Error("Subtitle file contained no readable WebVTT cues");
        if (controller.signal.aborted) return;
        setActiveCues(cues);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        console.warn("Failed loading subtitle track:", err);
        setSubtitleError(`Could not load ${track.label}. Try another subtitle track or stream.`);
      });

    return () => controller.abort();
  }, [selectedSub, subTracks]);

  // 4. Update Current Active Subtitle Cue
  useEffect(() => {
    if (!activeCues.length) {
      setCurrentActiveCue(null);
      return;
    }
    const cue = activeCues.find((c) => currentTime >= c.start && currentTime <= c.end);
    setCurrentActiveCue(cue || null);
  }, [currentTime, activeCues]);

  // Native iPhone fullscreen hides the custom subtitle overlay, so mirror the loaded
  // cues into a native track that is shown only while the video is natively fullscreen.
  const nativeTrackRef = useRef<TextTrack | null>(null);
  useEffect(() => {
    const video = videoRef.current;
    if (!video || typeof VTTCue === "undefined") return;
    nativeTrackRef.current ??= video.addTextTrack("subtitles", "Subtitles");
    const track = nativeTrackRef.current;
    for (const cue of Array.from(track.cues ?? [])) track.removeCue(cue);
    for (const c of activeCues) {
      const text = c.idText || c.enText ? [c.idText, c.enText].filter(Boolean).join("\n") : c.text;
      track.addCue(new VTTCue(c.start, c.end, text));
    }
  }, [activeCues]);

  useEffect(() => {
    const video = videoRef.current;
    const doc = document as WebkitDocument;
    const syncElementFullscreen = () =>
      setIsFullscreen(Boolean(doc.fullscreenElement || doc.webkitFullscreenElement));
    const onNativeBegin = () => {
      if (nativeTrackRef.current) nativeTrackRef.current.mode = "showing";
      setIsFullscreen(true);
    };
    const onNativeEnd = () => {
      if (nativeTrackRef.current) nativeTrackRef.current.mode = "hidden";
      setIsFullscreen(false);
    };
    document.addEventListener("fullscreenchange", syncElementFullscreen);
    document.addEventListener("webkitfullscreenchange", syncElementFullscreen);
    video?.addEventListener("webkitbeginfullscreen", onNativeBegin);
    video?.addEventListener("webkitendfullscreen", onNativeEnd);
    return () => {
      document.removeEventListener("fullscreenchange", syncElementFullscreen);
      document.removeEventListener("webkitfullscreenchange", syncElementFullscreen);
      video?.removeEventListener("webkitbeginfullscreen", onNativeBegin);
      video?.removeEventListener("webkitendfullscreen", onNativeEnd);
    };
  }, []);

  // 5. Video Event Listeners & Progress Persistence
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    // Buffered end of the range containing the playhead, else 0.
    const updateBuffered = () => {
      const t = video.currentTime;
      let end = 0;
      for (let i = 0; i < video.buffered.length; i++) {
        if (video.buffered.start(i) <= t && t <= video.buffered.end(i)) {
          end = video.buffered.end(i);
          break;
        }
      }
      setBuffered(end);
    };

    const onTimeUpdate = () => {
      setCurrentTime(video.currentTime);
      setDuration(video.duration || 0);
      updateBuffered();

      // Auto skip intro if enabled
      if (autoSkipIntro && streamData?.intro?.start && streamData?.intro?.end) {
        if (video.currentTime >= streamData.intro.start && video.currentTime < streamData.intro.end) {
          video.currentTime = streamData.intro.end;
        }
      }
    };

    const onPlay = () => setPlaying(true);
    const onPause = () => setPlaying(false);

    video.addEventListener("timeupdate", onTimeUpdate);
    video.addEventListener("play", onPlay);
    video.addEventListener("pause", onPause);
    video.addEventListener("progress", updateBuffered);

    // Save progress interval
    const interval = setInterval(() => {
      if (video.currentTime > 5 && video.duration > 0) {
        api.saveHistory({
          anime_id: anime.anilist_id,
          episode_number: episodeNumber,
          progress_seconds: video.currentTime,
          total_seconds: video.duration,
          title_romaji: anime.title_romaji,
          title_english: anime.title_english,
          cover_image: anime.cover_image_large,
        }).catch(() => {});
      }
    }, 5000);

    return () => {
      video.removeEventListener("timeupdate", onTimeUpdate);
      video.removeEventListener("play", onPlay);
      video.removeEventListener("pause", onPause);
      video.removeEventListener("progress", updateBuffered);
      clearInterval(interval);
    };
  }, [anime, episodeNumber, streamData, autoSkipIntro]);

  // 6. Dynamic Ambient Backlight Glow Canvas
  useEffect(() => {
    if (!ambientGlow || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const video = videoRef.current;
    const canvas = canvasRef.current;
    if (!video || !canvas) return;

    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return;

    let animId: number;
    const renderGlow = () => {
      if (!video.paused && !video.ended && video.readyState >= 2) {
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      }
      animId = requestAnimationFrame(renderGlow);
    };
    renderGlow();

    return () => {
      cancelAnimationFrame(animId);
    };
  }, [ambientGlow]);

  // Controls auto-hide.
  //
  // The previous implementation only scheduled the hide from ``mousemove``, so
  // if playback started without the pointer moving the timer was never armed
  // and the header/footer stayed on screen indefinitely.  The timer is now
  // armed whenever playback starts or the pointer interacts, and is cleared
  // whenever something needs the controls to stay put (pause, open menu,
  // reduced motion).
  const CONTROLS_IDLE_MS = 3000;
  const controlsTimeoutRef = useRef<number | null>(null);
  const anyMenuOpen = showSettingsMenu || showSubMenu || showEpisodesDrawer;
  const prefersReducedMotion =
    typeof window !== "undefined" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  const clearControlsTimer = useCallback(() => {
    if (controlsTimeoutRef.current !== null) {
      window.clearTimeout(controlsTimeoutRef.current);
      controlsTimeoutRef.current = null;
    }
  }, []);

  const armControlsTimer = useCallback(() => {
    clearControlsTimer();
    // Keep the chrome pinned while paused, while a menu is open, or when the
    // user asked for reduced motion.
    if (!playing || anyMenuOpen || prefersReducedMotion) return;
    controlsTimeoutRef.current = window.setTimeout(() => {
      controlsTimeoutRef.current = null;
      setShowControls(false);
    }, CONTROLS_IDLE_MS);
  }, [playing, anyMenuOpen, prefersReducedMotion, clearControlsTimer]);

  // Re-arm whenever playback state changes (play -> start countdown,
  // pause -> pin the controls) or a menu opens/closes.
  useEffect(() => {
    if (!playing) {
      setShowControls(true);
      clearControlsTimer();
      return;
    }
    armControlsTimer();
    return clearControlsTimer;
  }, [playing, anyMenuOpen, armControlsTimer, clearControlsTimer]);

  // Never leave a pending timer behind when the player unmounts.
  useEffect(() => clearControlsTimer, [clearControlsTimer]);

  // Clear pending flash timers when the player unmounts.
  useEffect(() => () => {
    if (centerFlashTimeoutRef.current !== null) window.clearTimeout(centerFlashTimeoutRef.current);
    if (seekFlashTimeoutRef.current !== null) window.clearTimeout(seekFlashTimeoutRef.current);
    if (singleTapTimeoutRef.current !== null) window.clearTimeout(singleTapTimeoutRef.current);
  }, []);

  // Only a real mouse reveals the controls on movement; touch reveals them by tapping.
  const handlePointerMove = (e: React.PointerEvent) => {
    if (e.pointerType !== "mouse") return;
    setShowControls(true);
    armControlsTimer();
  };

  const handlePointerDown = (e: React.PointerEvent) => {
    lastPointerTypeRef.current = e.pointerType;
    // Any touch while the controls are up (e.g. on a HUD button) restarts the idle countdown.
    if (e.pointerType !== "mouse" && showControls) armControlsTimer();
  };

  // Next / Previous episode handlers
  const currentIdx = episodesList.findIndex((e) => e.episode_number === episodeNumber);
  const nextEpisode = currentIdx >= 0 && currentIdx < episodesList.length - 1 ? episodesList[currentIdx + 1] : null;
  const prevEpisode = currentIdx > 0 ? episodesList[currentIdx - 1] : null;

  const togglePlay = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    const willPlay = video.paused;
    if (willPlay) {
      video.play();
    } else {
      video.pause();
    }
    // Flash the icon of the NEW state, like YouTube.
    flashKeyRef.current += 1;
    setCenterFlash({ kind: willPlay ? "play" : "pause", key: flashKeyRef.current });
    if (centerFlashTimeoutRef.current !== null) window.clearTimeout(centerFlashTimeoutRef.current);
    centerFlashTimeoutRef.current = window.setTimeout(() => {
      centerFlashTimeoutRef.current = null;
      setCenterFlash(null);
    }, 600);
  }, []);

  const toggleMute = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    video.muted = !video.muted;
    setMuted(video.muted);
  }, []);

  const toggleFullscreen = useCallback(() => {
    const container = containerRef.current as WebkitElement | null;
    if (!container) return;
    const doc = document as WebkitDocument;
    if (doc.fullscreenElement || doc.webkitFullscreenElement) {
      screen.orientation?.unlock?.();
      const exit = doc.exitFullscreen ?? doc.webkitExitFullscreen;
      Promise.resolve(exit?.call(doc)).catch(() => {});
      return;
    }
    const request = container.requestFullscreen ?? container.webkitRequestFullscreen;
    if (request) {
      // Phones stay upright in element fullscreen unless the orientation is locked.
      Promise.resolve(request.call(container))
        .then(() => (screen.orientation as LockableOrientation | undefined)?.lock?.("landscape"))
        .catch(() => {});
      return;
    }
    // iPhone Safari has no element fullscreen; only the <video> can go fullscreen natively.
    (videoRef.current as WebkitVideo | null)?.webkitEnterFullscreen?.();
  }, []);

  const selectManifestAudio = useCallback((index: number) => {
    const hls = hlsRef.current;
    if (hls && hls.audioTracks && index < hls.audioTracks.length) {
      hls.audioTrack = index;
    }
    setSelectedAudioTrack(index);
    writeLocal("aninyom:audio-track", String(index));
    setShowSettingsMenu(false);
  }, []);

  const selectSubtitle = useCallback((mode: string) => {
    setSelectedSub(mode);
    writeLocal(SUBTITLE_PREF_KEY, mode);
    setShowSubMenu(false);
  }, []);

  const selectQuality = useCallback((levelId: number, height?: number) => {
    if (hlsRef.current) {
      hlsRef.current.currentLevel = levelId;
    }
    setCurrentQuality(levelId);
    writeLocal(QUALITY_PREF_KEY, levelId === -1 ? "auto" : String(height ?? levelId));
    setShowSettingsMenu(false);
  }, []);

  const selectAudioMode = useCallback(
    (mode: "sub" | "dub") => {
      if (mode === streamMode) {
        setShowSettingsMenu(false);
        return;
      }
      const video = videoRef.current;
      if (video) resumeTimeRef.current = video.currentTime;
      setStreamMode(mode);
      writeLocal("aninyom:audio-mode", mode);
      setShowSettingsMenu(false);
    },
    [streamMode]
  );

  const handleVolumeChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = parseFloat(e.target.value);
    const video = videoRef.current;
    if (!video) return;
    video.volume = val;
    setVolume(val);
    setMuted(val === 0);
  };

  const handleSeek = (e: React.ChangeEvent<HTMLInputElement>) => {
    const time = parseFloat(e.target.value);
    const video = videoRef.current;
    if (!video) return;
    video.currentTime = time;
    setCurrentTime(time);
  };

  // Seek by delta seconds; repeated presses in the same direction accumulate
  // the shown amount and restart the fade-out timer.
  const seekBy = useCallback((delta: number) => {
    const video = videoRef.current;
    if (!video) return;
    const time = Math.min(video.duration || Infinity, Math.max(0, video.currentTime + delta));
    video.currentTime = time;
    setCurrentTime(time);
    const dir: -1 | 1 = delta < 0 ? -1 : 1;
    flashKeyRef.current += 1;
    const key = flashKeyRef.current;
    const accumulating = seekFlashTimeoutRef.current !== null;
    setSeekFlash((prev) => ({
      dir,
      amount: accumulating && prev && prev.dir === dir ? prev.amount + Math.abs(delta) : Math.abs(delta),
      key,
    }));
    if (seekFlashTimeoutRef.current !== null) window.clearTimeout(seekFlashTimeoutRef.current);
    seekFlashTimeoutRef.current = window.setTimeout(() => {
      seekFlashTimeoutRef.current = null;
      setSeekFlash(null);
    }, 600);
  }, []);

  // Mouse: a click toggles playback. Touch (YouTube-style): a tap shows/hides the controls,
  // whose centre button toggles playback; a double tap on the left/right third seeks ∓10s and
  // further quick taps keep adding. A side tap waits DOUBLE_TAP_MS before toggling the
  // controls so a double tap does not also flip them.
  const DOUBLE_TAP_MS = 300;
  const handleVideoClick = (e: React.MouseEvent<HTMLVideoElement>) => {
    if (lastPointerTypeRef.current === "mouse") {
      togglePlay();
      return;
    }
    const rect = e.currentTarget.getBoundingClientRect();
    const x = (e.clientX - rect.left) / rect.width;
    const side: -1 | 0 | 1 = x < 1 / 3 ? -1 : x > 2 / 3 ? 1 : 0;
    const now = performance.now();
    const prev = lastTapRef.current;
    lastTapRef.current = { at: now, side };
    if (singleTapTimeoutRef.current !== null) {
      window.clearTimeout(singleTapTimeoutRef.current);
      singleTapTimeoutRef.current = null;
    }
    if (side !== 0 && prev?.side === side && now - prev.at < DOUBLE_TAP_MS) {
      seekBy(side * 10);
      return;
    }
    const reveal = !showControls;
    singleTapTimeoutRef.current = window.setTimeout(() => {
      singleTapTimeoutRef.current = null;
      setShowControls(reveal);
      if (reveal) armControlsTimer();
      else clearControlsTimer();
    }, side === 0 ? 0 : DOUBLE_TAP_MS);
  };

  // Keyboard Shortcuts Listener (Space, ArrowLeft, ArrowRight, ArrowUp, ArrowDown, M, F, N, P)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const activeTag = (document.activeElement?.tagName || "").toLowerCase();
      if (activeTag === "input" || activeTag === "textarea") return;

      const video = videoRef.current;
      if (!video) return;

      switch (e.code) {
        case "Space":
          e.preventDefault();
          togglePlay();
          setShowControls(true);
          break;
        case "ArrowLeft":
          e.preventDefault();
          seekBy(-5);
          setShowControls(true);
          break;
        case "ArrowRight":
          e.preventDefault();
          seekBy(5);
          setShowControls(true);
          break;
        case "ArrowUp": {
          e.preventDefault();
          const newVol = Math.min(1, Math.round((video.volume + 0.1) * 100) / 100);
          video.volume = newVol;
          video.muted = false;
          setVolume(newVol);
          setMuted(false);
          setShowControls(true);
          break;
        }
        case "ArrowDown": {
          e.preventDefault();
          const newVol = Math.max(0, Math.round((video.volume - 0.1) * 100) / 100);
          video.volume = newVol;
          setVolume(newVol);
          setMuted(newVol === 0);
          setShowControls(true);
          break;
        }
        case "KeyM":
          e.preventDefault();
          toggleMute();
          setShowControls(true);
          break;
        case "KeyF":
          e.preventDefault();
          toggleFullscreen();
          break;
        case "KeyN":
          if (nextEpisode) {
            e.preventDefault();
            onSelectEpisode(nextEpisode.episode_number, nextEpisode.episode_id);
          }
          break;
        case "KeyP":
          if (prevEpisode) {
            e.preventDefault();
            onSelectEpisode(prevEpisode.episode_number, prevEpisode.episode_id);
          }
          break;
        case "KeyE":
          e.preventDefault();
          setShowEpisodesDrawer((prev) => !prev);
          break;
        case "Escape":
          if (showEpisodesDrawer) {
            e.preventDefault();
            setShowEpisodesDrawer(false);
          }
          break;
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [togglePlay, toggleMute, toggleFullscreen, nextEpisode, prevEpisode, onSelectEpisode, seekBy]);

  const formatTime = (seconds: number) => {
    const m = Math.floor(seconds / 60);
    const s = Math.floor(seconds % 60);
    return `${m}:${s < 10 ? "0" : ""}${s}`;
  };

  // Intro / Outro active check
  const isIntroActive = streamData?.intro && currentTime >= streamData.intro.start && currentTime <= streamData.intro.end;
  const isOutroActive = streamData?.outro && currentTime >= streamData.outro.start && currentTime <= streamData.outro.end;

  // Netflix-style Next Episode Floating Prompt check
  const isNearEnd =
    duration > 30 &&
    (currentTime >= duration - 40 || (streamData?.outro && currentTime >= streamData.outro.start));
  const showNextPrompt = isNearEnd && !!nextEpisode && !dismissNextPrompt;

  const displayTitle =
    lang === "en" && anime.title_english ? anime.title_english : anime.title_romaji;

  const modeAudioTracks = (streamData?.audio_tracks || []).filter(
    (track) => track.kind === "mode"
  );

  // Only render text that belongs to the selected track. A dual document that
  // is missing one half shows nothing rather than falling back to stripped tags.
  const showDualSubtitle = Boolean(
    selectedSub === "dual" && currentActiveCue?.idText && currentActiveCue?.enText
  );
  const activeSubtitleText =
    !currentActiveCue || selectedSub === "dual"
      ? ""
      : selectedSub === "id"
      ? currentActiveCue.idText ?? currentActiveCue.text
      : selectedSub === "en" || selectedSub === "en-ai"
      ? currentActiveCue.enText ?? currentActiveCue.text
      : currentActiveCue.text;

  // Track fills: played (accent), buffered-but-unplayed, rest. B >= P, both clamped.
  const playedPct = duration > 0 ? Math.min(100, (currentTime / duration) * 100) : 0;
  const bufferedPct = duration > 0 ? Math.min(100, Math.max(playedPct, (buffered / duration) * 100)) : 0;
  const volumePct = muted ? 0 : Math.round(volume * 100);

  return (
    <div
      ref={containerRef}
      onPointerMove={handlePointerMove}
      onPointerDown={handlePointerDown}
      className="media-player fixed inset-0 z-50 flex items-center justify-center select-none overflow-hidden"
      role="region"
      aria-label={`${displayTitle}, episode ${episodeNumber} player`}
    >
      {/* Dynamic Ambient Backlight Canvas */}
      {ambientGlow && (
        <canvas
          ref={canvasRef}
          width={64}
          height={36}
          className="media-player-glow absolute inset-0 w-full h-full object-cover filter blur-[80px] opacity-45 pointer-events-none scale-125 transition-opacity"
        />
      )}

      {/* Main Video Element */}
      <video
        ref={videoRef}
        onClick={handleVideoClick}
        playsInline
        className="media-player-video relative z-10 w-full h-full object-contain cursor-pointer"
      />

      {/* Center play/pause flash (icon of the new state) */}
      {centerFlash && (
        <div
          key={centerFlash.key}
          className="absolute inset-0 z-20 flex items-center justify-center pointer-events-none"
          aria-hidden="true"
        >
          <div className="media-center-flash-circle">
            {centerFlash.kind === "play" ? (
              <Play className="w-8 h-8 fill-white text-white ml-1" />
            ) : (
              <Pause className="w-8 h-8 fill-white text-white" />
            )}
          </div>
        </div>
      )}

      {/* Touch: centre play/pause that appears with the controls (hidden for mouse via CSS) */}
      <button
        type="button"
        onClick={togglePlay}
        className={`media-center-toggle ${showControls ? "is-visible" : ""}`}
        aria-label={playing ? "Pause" : "Play"}
      >
        {playing ? <Pause className="w-8 h-8 fill-current" /> : <Play className="w-8 h-8 fill-current ml-1" />}
      </button>

      {/* Side seek ± flash; repeated presses accumulate the amount */}
      {seekFlash && (
        <div
          key={seekFlash.key}
          className={`absolute top-1/2 -translate-y-1/2 z-20 pointer-events-none ${
            seekFlash.dir === -1 ? "media-seek-flash-left" : "media-seek-flash-right"
          }`}
          aria-hidden="true"
        >
          <div className="media-seek-flash-pill">
            {seekFlash.dir === -1 ? (
              <>
                <ChevronsLeft className="w-5 h-5" />
                <span>-{seekFlash.amount}</span>
              </>
            ) : (
              <>
                <span>+{seekFlash.amount}</span>
                <ChevronsRight className="w-5 h-5" />
              </>
            )}
          </div>
        </div>
      )}

      {/* Custom High-Fidelity Subtitle Overlay */}
      {selectedSub !== "off" && (showDualSubtitle || activeSubtitleText) && (
        <div
          className={`media-subtitles absolute left-6 right-6 z-20 flex flex-col items-center justify-center text-center sub-overlay pointer-events-none ${
            showControls ? "is-lifted" : ""
          }`}
        >
          {showDualSubtitle ? (
            // Dual-Subtitle Mode: Indonesian line on top, smaller English line below
            <div className="media-subtitle-box inline-flex flex-col items-center max-w-4xl">
              <div className="media-subtitle-id">{currentActiveCue?.idText}</div>
              <div className="media-subtitle-en">{currentActiveCue?.enText}</div>
            </div>
          ) : (
            // Single Track Mode
            <div className="media-subtitle-box inline-block max-w-4xl">{activeSubtitleText}</div>
          )}
        </div>
      )}

      {subtitleError && selectedSub !== "off" && (
        <div className="media-subtitle-message" role="status" aria-live="polite">
          {subtitleError}
        </div>
      )}

      {/* Netflix-Style Floating Next Episode Prompt Card */}
      {showNextPrompt && nextEpisode && (
        <div className="media-next-card absolute bottom-28 right-6 z-30 flex items-center gap-3 p-3.5 animate-fade-in max-w-sm">
          <div className="relative w-16 h-12 rounded-lg overflow-hidden bg-black/60 shrink-0">
            <img
              src={anime.cover_image_large}
              alt={`Episode ${nextEpisode.episode_number}`}
              className="w-full h-full object-cover"
            />
            <div className="media-next-art-overlay absolute inset-0 flex items-center justify-center">
              <Play className="w-4 h-4 fill-white text-white" />
            </div>
          </div>
          <div className="flex flex-col min-w-0 flex-1">
            <div className="flex items-center justify-between">
              <span className="media-next-label text-[10px] font-extrabold uppercase tracking-wider">
                Up Next • EP {nextEpisode.episode_number}
              </span>
              <button
                onClick={() => setDismissNextPrompt(true)}
                className="media-next-dismiss"
                aria-label="Dismiss next episode prompt"
                title="Dismiss"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
            <h4 className="text-xs font-bold text-white truncate">
              {nextEpisode.title || `Episode ${nextEpisode.episode_number}`}
            </h4>
            <button
              onClick={() => onSelectEpisode(nextEpisode.episode_number, nextEpisode.episode_id)}
              className="media-action-primary mt-1 inline-flex items-center gap-1.5 self-start"
              aria-label={`Play episode ${nextEpisode.episode_number}`}
            >
              <Play className="w-3 h-3 fill-current" />
              <span>Play Next</span>
            </button>
          </div>
        </div>
      )}

      {/* Skip Intro & Skip Outro Floating Buttons */}
      {isIntroActive && !showSubMenu && !showSettingsMenu && (
        <button
          onClick={() => {
            if (videoRef.current && streamData?.intro?.end) {
              videoRef.current.currentTime = streamData.intro.end;
            }
          }}
          className="media-skip-button absolute bottom-28 right-8 z-30 flex items-center gap-2 px-5 py-2.5 text-xs md:text-sm font-bold"
        >
          <SkipForward className="w-4 h-4 fill-white" />
          {t.playerSkipIntro}
        </button>
      )}

      {isOutroActive && !showSubMenu && !showSettingsMenu && (
        <button
          onClick={() => {
            if (videoRef.current && streamData?.outro?.end) {
              videoRef.current.currentTime = streamData.outro.end;
            }
          }}
          className="media-skip-button absolute bottom-28 right-8 z-30 flex items-center gap-2 px-5 py-2.5 text-xs md:text-sm font-bold"
        >
          <SkipForward className="w-4 h-4 fill-black" />
          {t.playerSkipOutro}
        </button>
      )}

      {/* Loading Spinner */}
      {loading && (
        <div className="media-status-layer absolute inset-0 z-30 flex flex-col items-center justify-center" role="status" aria-live="polite">
          <div className="media-loading-mark"><Play className="h-5 w-5 fill-current" /></div>
          <div className="media-loading-track" aria-hidden="true"><span /></div>
          <span className="media-status-copy">Loading stream</span>
        </div>
      )}

      {/* Error View */}
      {error && (
        <div className="media-status-layer absolute inset-0 z-30 flex flex-col items-center justify-center p-6 text-center" role="alert">
          <div className="media-error-panel max-w-md">
            <h3 className="media-error-title">Streaming Error</h3>
            <p className="media-error-copy">{error}</p>
            <button
              onClick={onClose}
              className="media-close-action"
            >
              Close Player
            </button>
          </div>
        </div>
      )}

      {/* Top Header Overlay */}
      <div
        className={`media-player-header absolute top-0 left-0 right-0 z-30 p-4 md:p-6 flex items-center justify-between transition-opacity duration-300 ${
          showControls ? "is-visible" : "opacity-0"
        }`}
      >
        <div className="media-player-heading flex items-center gap-3">
          <span className="media-episode-tag">EP {episodeNumber}</span>
          <div className="min-w-0">
            <h2 className="media-player-title">
              {displayTitle}
            </h2>
            <p className="media-player-meta">
              {streamData?.server || "Stream"} <span aria-hidden="true">/</span> {currentQuality === -1 ? "Auto" : qualityLevels[currentQuality]?.height ? `${qualityLevels[currentQuality].height}p` : "Auto"}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onOpenDetails}
            className="media-player-tool-button"
            title={t.details}
            aria-label={t.details}
          >
            <Info className="w-4 h-4" />
          </button>

          <button
            onClick={() => setAmbientGlow(!ambientGlow)}
            title={t.playerAmbientGlow}
            aria-label={t.playerAmbientGlow}
            aria-pressed={ambientGlow}
            className={`media-player-tool-button ${ambientGlow ? "is-active" : ""}`}
          >
            <Sparkles className="w-4 h-4" />
          </button>

          <button
            onClick={onClose}
            className="media-player-tool-button"
            aria-label="Close player"
            title="Close player"
          >
            <X className="w-5 h-5" />
          </button>
        </div>
      </div>

      {/* Bottom Controls HUD */}
      <div
        className={`media-player-hud absolute bottom-0 left-0 right-0 z-30 p-4 md:p-6 transition-opacity duration-300 flex flex-col gap-2 ${
          showControls ? "is-visible" : "opacity-0"
        }`}
      >
        {/* Scrubber Progress Bar */}
        <div className="media-scrubber-row flex items-center gap-3 w-full">
          <span className="media-timecode text-xs font-mono min-w-[45px]">
            {formatTime(currentTime)}
          </span>
          <div className="relative flex-grow flex items-center group">
            <input
              type="range"
              min={0}
              max={duration || 100}
              step={0.1}
              value={currentTime}
              onChange={handleSeek}
              aria-label="Seek in episode"
              aria-valuetext={`${formatTime(currentTime)} of ${formatTime(duration)}`}
              className="media-range media-seek-range w-full h-1.5 rounded-lg appearance-none cursor-pointer"
              style={{
                background: `linear-gradient(to right, #e86545 0 ${playedPct}%, rgba(244,239,233,.45) ${playedPct}% ${bufferedPct}%, rgba(244,239,233,.24) ${bufferedPct}% 100%)`,
              }}
            />
          </div>
          <span className="media-timecode media-timecode-muted text-xs font-mono min-w-[45px]">
            {formatTime(duration)}
          </span>
        </div>

        {/* Buttons Bar */}
        <div className="media-controls-row flex items-center justify-between pt-1">
          {/* Playback and audio controls */}
          <div className="media-control-group media-left-controls flex items-center gap-2 md:gap-3">
            {/* Previous Episode Button */}
            <button
              onClick={() => prevEpisode && onSelectEpisode(prevEpisode.episode_number, prevEpisode.episode_id)}
              disabled={!prevEpisode}
              title={prevEpisode ? `Previous Episode (EP ${prevEpisode.episode_number}) [P]` : "No previous episode"}
              aria-label="Previous episode"
              className={`media-control-button media-episode-skip ${prevEpisode ? "is-available" : "is-disabled"}`}
            >
              <SkipBack className="w-5 h-5 fill-current" />
            </button>

            {/* Rewind 10s */}
            <button
              onClick={() => seekBy(-10)}
              title="Rewind 10s [Left Arrow]"
              aria-label="Rewind 10 seconds"
              className="media-control-button media-seek-button hidden sm:flex items-center justify-center"
            >
              <RotateCcw className="w-4 h-4" />
            </button>

            {/* Play / Pause Primary Button */}
            <button
              onClick={togglePlay}
              title={playing ? "Pause [Space]" : "Play [Space]"}
              aria-label={playing ? "Pause" : "Play"}
              className="media-control-play"
            >
              {playing ? <Pause className="w-5 h-5 fill-white" /> : <Play className="w-5 h-5 fill-white ml-0.5" />}
            </button>

            {/* Forward 10s */}
            <button
              onClick={() => seekBy(10)}
              title="Fast Forward 10s [Right Arrow]"
              aria-label="Forward 10 seconds"
              className="media-control-button media-seek-button hidden sm:flex items-center justify-center"
            >
              <RotateCw className="w-4 h-4" />
            </button>

            {/* Next Episode Button */}
            <button
              onClick={() => nextEpisode && onSelectEpisode(nextEpisode.episode_number, nextEpisode.episode_id)}
              disabled={!nextEpisode}
              title={nextEpisode ? `Next Episode (EP ${nextEpisode.episode_number}) [N]` : "No next episode"}
              aria-label="Next episode"
              className={`media-control-button media-episode-skip ${nextEpisode ? "is-available" : "is-disabled"}`}
            >
              <SkipForward className="w-5 h-5 fill-current" />
            </button>

            {/* Volume Controls */}
            <div className="media-volume-controls flex items-center gap-2 group ml-2">
              <button
                onClick={toggleMute}
                title={muted ? "Unmute [M]" : "Mute [M]"}
                aria-label={muted ? "Unmute" : "Mute"}
                className="media-control-button media-volume-button"
              >
                {muted || volume === 0 ? <VolumeX className="w-5 h-5" /> : <Volume2 className="w-5 h-5" />}
              </button>
              <input
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={muted ? 0 : volume}
                onChange={handleVolumeChange}
                aria-label="Volume"
                aria-valuetext={`${Math.round((muted ? 0 : volume) * 100)} percent`}
                className="media-range media-volume-range w-16 h-1 rounded-lg appearance-none cursor-pointer"
                style={{
                  background: `linear-gradient(to right, #e86545 0 ${volumePct}%, rgba(244,239,233,.24) ${volumePct}% 100%)`,
                }}
              />
            </div>
          </div>

          {/* Right Buttons: Episodes Drawer, Subtitles, Quality, Fullscreen */}
          <div className="media-control-group media-right-controls flex items-center gap-2 md:gap-3 relative">
            {/* Episodes Button */}
            <button
              onClick={() => {
                setShowEpisodesDrawer(!showEpisodesDrawer);
                setShowSubMenu(false);
                setShowSettingsMenu(false);
              }}
              title="Episodes Drawer [E]"
              aria-label="Episodes"
              aria-pressed={showEpisodesDrawer}
              className="media-episodes-toggle"
            >
              <ListVideo className="w-4 h-4" />
              <span className="hidden sm:inline">Episodes</span>
            </button>

            {/* Subtitle Selector */}
            <div className="relative">
              <button
                onClick={() => {
                  setShowSubMenu(!showSubMenu);
                  setShowSettingsMenu(false);
                }}
                className={`media-tool-button ${selectedSub !== "off" ? "is-active" : ""}`}
                aria-label={t.playerSubtitles}
                title={t.playerSubtitles}
                aria-pressed={selectedSub !== "off"}
              >
                <Captions className="w-5 h-5" />
              </button>

              {showSubMenu && (
                <div className="media-menu absolute bottom-12 right-0 w-64 glass-dropdown rounded-2xl p-2 shadow-2xl flex flex-col gap-1 z-40" role="group" aria-label={t.playerSubtitles}>
                  <div className="media-menu-heading px-3 py-1.5 text-[11px] font-bold uppercase tracking-wider">
                    {t.playerSubtitles}
                  </div>
                  <button
                    onClick={() => selectSubtitle("dual")}
                    className="media-menu-option flex items-center justify-between px-3 py-2 rounded-xl text-xs font-semibold"
                    aria-pressed={selectedSub === "dual"}
                    disabled={!hasSubtitleTrack("dual")}
                    title={!hasSubtitleTrack("dual") ? "Dual subtitles are not available for this episode" : undefined}
                  >
                    <span>{t.playerDualSub}</span>
                    {hasSubtitleTrack("dual")
                      ? selectedSub === "dual" && <Check className="media-menu-check w-4 h-4" />
                      : <span className="media-track-unavailable">Unavailable</span>}
                  </button>
                  <button
                    onClick={() => selectSubtitle("id")}
                    className="media-menu-option flex items-center justify-between px-3 py-2 rounded-xl text-xs font-semibold"
                    aria-pressed={selectedSub === "id"}
                    disabled={!hasSubtitleTrack("id")}
                    title={!hasSubtitleTrack("id") ? "Indonesian subtitles are not available for this episode" : undefined}
                  >
                    <span>{t.playerIndoSub}</span>
                    {hasSubtitleTrack("id")
                      ? selectedSub === "id" && <Check className="media-menu-check w-4 h-4" />
                      : <span className="media-track-unavailable">Unavailable</span>}
                  </button>
                  <button
                    onClick={() => selectSubtitle("en")}
                    className="media-menu-option flex items-center justify-between px-3 py-2 rounded-xl text-xs font-semibold"
                    aria-pressed={selectedSub === "en"}
                    disabled={!hasSubtitleTrack("en")}
                    title={!hasSubtitleTrack("en") ? "No English source subtitle track was provided for this episode" : undefined}
                  >
                    <span>English (Source)</span>
                    {hasSubtitleTrack("en")
                      ? selectedSub === "en" && <Check className="media-menu-check w-4 h-4" />
                      : <span className="media-track-unavailable">Unavailable</span>}
                  </button>
                  <button
                    onClick={() => selectSubtitle("en-ai")}
                    className="media-menu-option flex items-center justify-between px-3 py-2 rounded-xl text-xs font-semibold"
                    aria-pressed={selectedSub === "en-ai"}
                    disabled={!hasSubtitleTrack("en-ai")}
                    title={!hasSubtitleTrack("en-ai") ? "AI English requires an Indonesian subtitle source" : undefined}
                  >
                    <span>English (AI)</span>
                    {hasSubtitleTrack("en-ai")
                      ? selectedSub === "en-ai" && <Check className="media-menu-check w-4 h-4" />
                      : <span className="media-track-unavailable">Unavailable</span>}
                  </button>
                  <button
                    onClick={() => selectSubtitle("off")}
                    className="media-menu-option flex items-center justify-between px-3 py-2 rounded-xl text-xs font-semibold"
                    aria-pressed={selectedSub === "off"}
                  >
                    <span>{t.playerSubOff}</span>
                    {selectedSub === "off" && <Check className="media-menu-check w-4 h-4" />}
                  </button>
                </div>
              )}
            </div>

            {/* Quality Selector */}
            <div className="relative">
              <button
                onClick={() => {
                  setShowSettingsMenu(!showSettingsMenu);
                  setShowSubMenu(false);
                }}
                className="media-tool-button"
                aria-label={t.playerSettings}
                title={t.playerSettings}
                aria-expanded={showSettingsMenu}
              >
                <Settings className="w-5 h-5" />
              </button>

              {showSettingsMenu && (
                <div className="media-menu absolute bottom-12 right-0 w-48 glass-dropdown rounded-2xl p-2 shadow-2xl flex flex-col gap-1 z-40" role="group" aria-label={t.playerSettings}>
                  {(manifestAudio.length > 0 || modeAudioTracks.length > 0) && (
                    <>
                      <div className="media-menu-heading px-3 py-1.5 text-[11px] font-bold uppercase tracking-wider">
                        Audio
                      </div>
                      {manifestAudio.length > 0
                        ? manifestAudio.map((track, index) => (
                            <button
                              key={`${track.lang}-${index}`}
                              onClick={() => selectManifestAudio(index)}
                              className="media-menu-option flex items-center justify-between px-3 py-2 rounded-xl text-xs font-semibold"
                              aria-pressed={selectedAudioTrack === index}
                            >
                              <span>{audioRenditionLabel(track, manifestAudio.length)}</span>
                              {selectedAudioTrack === index && (
                                <Check className="media-menu-check w-4 h-4" />
                              )}
                            </button>
                          ))
                        : modeAudioTracks.map((track) => (
                            <button
                              key={track.mode || track.lang}
                              onClick={() => {
                                if (track.mode === "sub" || track.mode === "dub") {
                                  selectAudioMode(track.mode);
                                }
                              }}
                              className="media-menu-option flex items-center justify-between px-3 py-2 rounded-xl text-xs font-semibold"
                              aria-pressed={streamMode === track.mode}
                            >
                              <span>{track.label}</span>
                              {streamMode === track.mode && (
                                <Check className="media-menu-check w-4 h-4" />
                              )}
                            </button>
                          ))}
                      <div className="my-1 h-px bg-white/10" />
                    </>
                  )}
                  <div className="media-menu-heading px-3 py-1.5 text-[11px] font-bold uppercase tracking-wider">
                    {t.playerQuality}
                  </div>
                  <button
                    onClick={() => selectQuality(-1)}
                    className="media-menu-option flex items-center justify-between px-3 py-2 rounded-xl text-xs font-semibold"
                    aria-pressed={currentQuality === -1}
                  >
                    <span>Auto</span>
                    {currentQuality === -1 && <Check className="media-menu-check w-4 h-4" />}
                  </button>
                  {qualityLevels.map((lvl) => (
                    <button
                      key={lvl.id}
                      onClick={() => selectQuality(lvl.id, lvl.height)}
                      className="media-menu-option flex items-center justify-between px-3 py-2 rounded-xl text-xs font-semibold"
                      aria-pressed={currentQuality === lvl.id}
                    >
                      <span>{lvl.height}p</span>
                      {currentQuality === lvl.id && <Check className="media-menu-check w-4 h-4" />}
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* Fullscreen Button */}
            <button
              onClick={toggleFullscreen}
              className="media-tool-button"
              aria-label={isFullscreen ? "Exit fullscreen" : "Enter fullscreen"}
              title={isFullscreen ? "Exit fullscreen" : "Enter fullscreen"}
            >
              {isFullscreen ? <Minimize className="w-5 h-5" /> : <Maximize className="w-5 h-5" />}
            </button>
          </div>
        </div>
      </div>

      {/* Netflix-Style Sliding Episode Drawer Overlay */}
      {showEpisodesDrawer && (
        <div className="media-drawer-layer fixed inset-0 z-50 flex justify-end">
          <button
            type="button"
            onClick={() => setShowEpisodesDrawer(false)}
            className="media-drawer-scrim absolute inset-0"
            aria-label="Close episode list"
          />

          <div
            className="media-drawer relative w-full max-w-sm sm:max-w-md h-full flex flex-col z-10 animate-slide-left"
            role="dialog"
            aria-modal="true"
            aria-labelledby="episode-drawer-title"
          >
            <div className="media-drawer-header p-5 flex items-center justify-between shrink-0">
              <div>
                <div className="flex items-center gap-2">
                  <ListVideo className="media-drawer-icon w-5 h-5" />
                  <h3 id="episode-drawer-title" className="text-base font-extrabold text-white">Episodes</h3>
                </div>
                <p className="media-drawer-subtitle text-xs truncate max-w-xs mt-0.5">
                  {displayTitle} / {episodesList.length} Episodes
                </p>
              </div>
              <button
                onClick={() => setShowEpisodesDrawer(false)}
                className="media-player-tool-button"
                aria-label="Close episode list"
                title="Close drawer [Esc]"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Episodes List Container */}
            <div className="media-episodes-list flex-1 overflow-y-auto p-4 space-y-2.5 custom-scrollbar">
              {episodesList.map((ep) => {
                const isCurrent = ep.episode_number === episodeNumber;
                const hist = historyList.find(
                  (h) => h.anilist_id === anime.anilist_id && h.episode_number === ep.episode_number
                );
                const isWatched =
                  hist &&
                  hist.total_seconds > 0 &&
                  hist.progress_seconds / hist.total_seconds >= 0.85;
                const progressPct =
                  hist && hist.total_seconds > 0
                    ? Math.min(100, Math.round((hist.progress_seconds / hist.total_seconds) * 100))
                    : 0;

                const cleanTitle = (() => {
                  if (!ep.title) return `Episode ${ep.episode_number}`;
                  const t = ep.title.trim();
                  if (/^(?:Episode|Ep\.?|EP)?\s*\d+$/i.test(t)) return `Episode ${ep.episode_number}`;
                  const c = t.replace(/^(?:Episode|Ep\.?|EP)?\s*\d+\s*[:\-–—\.]\s*/i, "").trim();
                  return c.length > 0 ? c : `Episode ${ep.episode_number}`;
                })();

                const epDuration = anime.duration_per_ep ? `${anime.duration_per_ep}m` : null;

                return (
                  <button
                    type="button"
                    key={ep.episode_id}
                    ref={isCurrent ? activeEpRef : null}
                    onClick={() => {
                      onSelectEpisode(ep.episode_number, ep.episode_id);
                      setShowEpisodesDrawer(false);
                    }}
                    className={`media-episode-row group p-2.5 sm:p-3 flex items-center gap-3 ${isCurrent ? "is-current" : ""}`}
                    aria-current={isCurrent ? "step" : undefined}
                  >
                    {/* Episode Number */}
                    <span className={`media-episode-number w-6 text-center text-xs sm:text-sm font-bold shrink-0 ${isCurrent ? "is-current" : ""}`}>
                      {ep.episode_number}
                    </span>

                    <span className="media-episode-art relative w-24 sm:w-28 aspect-video rounded-lg overflow-hidden shrink-0">
                      <img
                        src={anime.banner_image || anime.cover_image_large}
                        alt={`EP ${ep.episode_number}`}
                        className="w-full h-full object-cover group-hover:scale-105 transition-transform"
                      />
                      {isCurrent ? (
                        <span className="media-episode-art-state media-episode-current-overlay absolute inset-0 flex items-center justify-center">
                          <Play className="w-5 h-5 fill-current" />
                        </span>
                      ) : isWatched ? (
                        <span className="media-episode-art-state media-episode-watched-overlay absolute inset-0 flex items-center justify-center">
                          <CheckCircle2 className="w-5 h-5" />
                        </span>
                      ) : (
                        <span className="media-episode-art-state media-episode-hover-overlay absolute inset-0 flex items-center justify-center">
                          <Play className="w-5 h-5 fill-current" />
                        </span>
                      )}
                      {progressPct > 0 && (
                        <span className="media-episode-progress absolute bottom-0 inset-x-0 h-1">
                          <span className="media-episode-progress-value block h-full" style={{ width: `${progressPct}%` }} />
                        </span>
                      )}
                    </span>

                    <span className="media-episode-meta flex-1 min-w-0 pr-1">
                      <span className="media-episode-heading flex items-baseline justify-between gap-2 mb-0.5">
                        <span className={`media-episode-title text-xs sm:text-sm font-bold truncate ${isCurrent ? "is-current" : ""}`}>
                          {cleanTitle}
                        </span>
                        {epDuration && <span className="media-episode-duration text-[11px] font-medium shrink-0">{epDuration}</span>}
                      </span>
                      <span className={`media-episode-status ${isCurrent ? "is-current" : isWatched ? "is-watched" : ""}`}>
                        {isCurrent ? "Now Playing" : isWatched ? "Watched" : "Available"}
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
