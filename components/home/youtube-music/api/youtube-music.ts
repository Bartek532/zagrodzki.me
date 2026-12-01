import "server-only";

import { AuthType, YTMusic } from "ytmusic-ts";

import env from "@/env.config";
import { getValue, setValue } from "@/lib/kv/utils";

import { TRACK_STATUS } from "../types";

const DEFAULT_DURATION_SECONDS = 180;
const PLAYBACK_BUFFER_SECONDS = 30;
const COOKIE_KEY = "youtube-music:cookie";
const TRACK_KEY = "youtube-music:track";

interface StoredTrack {
  name: string;
  artists: string;
  thumbnail: string;
  albumName: string;
  url: string;
}

const parseCookie = (cookie: string) =>
  new Map(
    cookie.split(";").map((part) => {
      const [name = "", ...value] = part.trim().split("=");
      return [name, value.join("=")] as const;
    }),
  );

const getFreshCookie = async () => {
  const seed = env.YTMUSIC_COOKIE;

  if (!seed) {
    return null;
  }

  const stored = await getValue(COOKIE_KEY);
  const saved = stored ? (JSON.parse(stored) as { seed: string; cookie: string }) : null;
  const cookie = saved?.seed === seed ? saved.cookie : seed;

  const response = await fetch("https://music.youtube.com/", {
    headers: { cookie, "user-agent": "Mozilla/5.0" },
    cache: "no-store",
  });

  const jar = parseCookie(cookie);

  for (const setCookie of response.headers.getSetCookie()) {
    const [name = "", ...value] = (setCookie.split(";")[0] ?? "").split("=");
    const joined = value.join("=");

    if (joined) {
      jar.set(name, joined);
    } else {
      jar.delete(name);
    }
  }

  const refreshed = [...jar].map(([name, value]) => `${name}=${value}`).join("; ");

  await setValue(COOKIE_KEY, JSON.stringify({ seed, cookie: refreshed }));

  return refreshed;
};

const getSavedTrack = async () => {
  const stored = await getValue(TRACK_KEY);

  return stored ? (JSON.parse(stored) as StoredTrack) : null;
};

type Thumbnail = { url: string; width?: number; height?: number };

const getThumbnailUrl = (thumbnails: Thumbnail[] | null | undefined, videoId: string) => {
  const largest = thumbnails?.reduce<Thumbnail | undefined>((best, thumb) => {
    if (!best) {
      return thumb;
    }

    const bestSize = (best.width ?? 0) * (best.height ?? 0);
    const thumbSize = (thumb.width ?? 0) * (thumb.height ?? 0);

    return thumbSize > bestSize ? thumb : best;
  }, undefined);

  if (largest?.url) {
    return upscaleThumbnailUrl(largest.url);
  }

  return `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
};

const upscaleThumbnailUrl = (url: string) => {
  if (url.includes("ytimg.com")) {
    return url.replace(/\/(default|mqdefault)\.jpg$/, "/hqdefault.jpg");
  }

  if (url.includes("googleusercontent.com") || url.includes("ggpht.com")) {
    return url
      .replace(/=w\d+-h\d+[^&]*/, "=w544-h544-l90-rj")
      .replace(/=s\d+(-c)?/, "=s544$1");
  }

  return url;
};

const parsePlayedSecondsAgo = (played?: string) => {
  if (!played) {
    return null;
  }

  const label = played.toLowerCase().trim();

  if (label === "just now") {
    return 0;
  }

  const relativeMatch = label.match(/^(\d+)\s+(second|minute|hour)s?\s+ago$/);

  if (relativeMatch) {
    const value = Number(relativeMatch[1]);
    const unit = relativeMatch[2];

    if (unit === "second") return value;
    if (unit === "minute") return value * 60;
    if (unit === "hour") return value * 3600;
  }

  return null;
};

const isProbablyNowPlaying = (played: string | undefined, durationSeconds?: number) => {
  if (!played) {
    return false;
  }

  const label = played.toLowerCase().trim();

  // History groups by shelf ("Today", "Yesterday", …) — not an exact timestamp.
  if (label === "today" || label === "earlier today") {
    return true;
  }

  const secondsAgo = parsePlayedSecondsAgo(played);

  if (secondsAgo === null) {
    return false;
  }

  const duration = (durationSeconds ?? DEFAULT_DURATION_SECONDS) + PLAYBACK_BUFFER_SECONDS;

  return secondsAgo <= duration;
};

export const fetchLastTrack = async () => {
  const saved = await getSavedTrack().catch(() => null);
  const fallback = saved && { ...saved, status: TRACK_STATUS.OFFLINE };

  try {
    const cookie = await getFreshCookie();

    if (!cookie) {
      return fallback;
    }

    const client = new YTMusic({ auth: { type: AuthType.BROWSER, cookie } });
    const [item] = await client.getHistory();

    if (!item?.videoId || !item?.title) {
      console.warn("[youtube-music] empty history");
      return fallback;
    }

    const played = typeof item.played === "string" ? item.played : undefined;

    const track: StoredTrack = {
      name: item.title,
      artists:
        (item.artists ?? []).map((artist: { name: string }) => artist.name).join(", ") ||
        "Unknown artist",
      thumbnail: getThumbnailUrl(item.thumbnails, item.videoId),
      albumName: item.album?.name || item.title,
      url: `https://music.youtube.com/watch?v=${item.videoId}`,
    };

    await setValue(TRACK_KEY, JSON.stringify(track));

    return {
      ...track,
      status: isProbablyNowPlaying(played, item.duration_seconds)
        ? TRACK_STATUS.ONLINE
        : TRACK_STATUS.OFFLINE,
    };
  } catch (error) {
    console.error("[youtube-music]", error);
    return fallback;
  }
};
