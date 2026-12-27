import { Hono } from 'hono';

import { cache } from '@/middleware/cache';
import type { AppEnv } from '@/types';

const API_BASE_URL = 'https://api.listenbrainz.org/1';
const ROUTE_PATH = '/listenbrainz/now-playing';
const CACHE_TTL = 15;

const app = new Hono<AppEnv>();

type ListenBrainzListen = {
	listened_at?: number;
	track_metadata?: {
		track_name?: string;
		artist_name?: string;
		release_name?: string;
		additional_info?: Record<string, unknown>;
		mbid_mapping?: {
			release_mbid?: string;
			release_group_mbid?: string;
			caa_id?: number;
			caa_release_mbid?: string;
		};
	};
};

type ListenBrainzResponse = {
	payload?: {
		listens?: ListenBrainzListen[];
		playing_now?: boolean;
	};
};

type ITunesSearchResponse = {
	results?: Array<{
		artistName?: string;
		collectionName?: string;
		trackName?: string;
		artworkUrl100?: string;
	}>;
};

function normalizeText(value: string): string {
	return value
		.normalize('NFKC')
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]/gu, '');
}

async function resolveCover(listen: ListenBrainzListen): Promise<string | null> {
	const metadata = listen.track_metadata;

	if (!metadata) {
		return null;
	}

	const mapping = metadata.mbid_mapping;

	// 1. 優先使用 ListenBrainz 提供的 Cover Art Archive 資訊。
	if (mapping?.caa_id && mapping.caa_release_mbid && /^\d+$/.test(String(mapping.caa_id))) {
		return `https://coverartarchive.org/release/${encodeURIComponent(mapping.caa_release_mbid)}/${mapping.caa_id}-250.jpg`;
	}

	// 2. 使用 MusicBrainz Release ID 嘗試取得封面。
	if (mapping?.release_mbid) {
		return `https://coverartarchive.org/release/${encodeURIComponent(mapping.release_mbid)}/front-250`;
	}

	// 3. 沒有 MusicBrainz 對應資料時，使用 iTunes 搜尋。
	const artist = metadata.artist_name;
	const title = metadata.track_name;
	const album = metadata.release_name;

	if (!artist || (!album && !title)) {
		return null;
	}

	const term = [artist, album ?? title].join(' ');
	const searchUrl = new URL('https://itunes.apple.com/search');

	searchUrl.search = new URLSearchParams({
		term,
		entity: 'album',
		limit: '5',
	}).toString();

	try {
		const cacheKey = new Request(searchUrl.toString());
		const cached = await caches.default.match(cacheKey);

		let data: ITunesSearchResponse;

		if (cached) {
			data = (await cached.json()) as ITunesSearchResponse;
		} else {
			const response = await fetch(searchUrl, {
				headers: {
					Accept: 'application/json',
					'User-Agent': 'SamHacker-Website/1.0 (https://samhacker.xyz)',
				},
				signal: AbortSignal.timeout(5000),
			});

			if (!response.ok) {
				return null;
			}

			data = (await response.json()) as ITunesSearchResponse;

			const cacheResponse = new Response(JSON.stringify(data), {
				headers: {
					'Content-Type': 'application/json',
					'Cache-Control': 'public, max-age=86400',
				},
			});

			await caches.default.put(cacheKey, cacheResponse);
		}

		const normalizedArtist = normalizeText(artist);
		const normalizedAlbum = normalizeText(album ?? title ?? '');

		const matched = data.results?.find((item) => {
			if (!item.artworkUrl100 || !item.artistName) {
				return false;
			}

			const itemArtist = normalizeText(item.artistName);
			const itemAlbum = normalizeText(item.collectionName ?? '');

			return itemArtist === normalizedArtist && itemAlbum === normalizedAlbum;
		});

		if (!matched?.artworkUrl100) {
			return null;
		}

		return matched.artworkUrl100.replace(/100x100bb/, 600 + 'x' + 600 + 'bb');
	} catch (error) {
		console.error('[ListenBrainz] Cover lookup failed:', {
			message: error instanceof Error ? error.message : String(error),
		});

		return null;
	}
}

function getHttpUrl(value: unknown): string | null {
	if (typeof value !== 'string') {
		return null;
	}

	try {
		const url = new URL(value);

		if (url.protocol !== 'http:' && url.protocol !== 'https:') {
			return null;
		}

		return url.toString();
	} catch {
		return null;
	}
}

async function formatListen(listen: ListenBrainzListen, isPlaying: boolean, username: string) {
	const metadata = listen.track_metadata;
	const additionalInfo = metadata?.additional_info;

	return {
		isPlaying,
		title: metadata?.track_name ?? null,
		artist: metadata?.artist_name ?? null,
		album: metadata?.release_name ?? null,
		cover: await resolveCover(listen),
		trackUrl: getHttpUrl(additionalInfo?.origin_url ?? additionalInfo?.track_url),
		listenedAt: typeof listen.listened_at === 'number' ? listen.listened_at : null,
		profileUrl: `https://listenbrainz.org/user/${encodeURIComponent(username)}/`,
	};
}

app.use('*', async (c, next) => {
	const url = new URL(c.req.url);

	if (url.pathname !== ROUTE_PATH) {
		return c.text('Not Found', 404);
	}

	if (c.req.method !== 'GET') {
		c.header('Allow', 'GET');
		return c.text('Method Not Allowed', 405);
	}

	if (url.searchParams.size > 0) {
		return c.text('Query parameters are not supported', 400);
	}

	if (!c.env.LISTENBRAINZ_USERNAME?.trim()) {
		return c.text('Missing ListenBrainz username', 500);
	}

	await next();
});

app.use('*', cache({ ttl: CACHE_TTL }));

app.get('*', async (c) => {
	const username = c.env.LISTENBRAINZ_USERNAME.trim();
	const encodedUsername = encodeURIComponent(username);

	const requestHeaders = {
		Accept: 'application/json',
		'User-Agent': 'SamHacker-Website/1.0 (https://samhacker.xyz)',
	};

	try {
		// 1. 優先取得目前播放中的歌曲。
		const playingResponse = await fetch(`${API_BASE_URL}/user/${encodedUsername}/playing-now`, {
			method: 'GET',
			headers: requestHeaders,
		});

		if (playingResponse.status === 404) {
			return c.json(
				{
					error: 'ListenBrainz user not found',
				},
				404,
			);
		}

		if (!playingResponse.ok) {
			console.error('[ListenBrainz] Playing-now request failed:', {
				status: playingResponse.status,
			});

			return c.json(
				{
					error: 'ListenBrainz upstream request failed',
				},
				502,
			);
		}

		const playingData = (await playingResponse.json()) as ListenBrainzResponse;

		const currentListen = playingData.payload?.listens?.[0];

		if (currentListen) {
			return c.json(await formatListen(currentListen, true, username));
		}

		// 2. 沒有正在播放的歌曲時，取得最近一筆聆聽紀錄。
		const recentResponse = await fetch(`${API_BASE_URL}/user/${encodedUsername}/listens?count=1`, {
			method: 'GET',
			headers: requestHeaders,
		});

		if (recentResponse.status === 404) {
			return c.json(
				{
					error: 'ListenBrainz user not found',
				},
				404,
			);
		}

		if (!recentResponse.ok) {
			console.error('[ListenBrainz] Recent listens request failed:', {
				status: recentResponse.status,
			});

			return c.json(
				{
					error: 'ListenBrainz upstream request failed',
				},
				502,
			);
		}

		const recentData = (await recentResponse.json()) as ListenBrainzResponse;

		const recentListen = recentData.payload?.listens?.[0];

		if (recentListen) {
			return c.json(await formatListen(recentListen, false, username));
		}

		// 3. 帳號目前沒有任何可顯示的聆聽紀錄。
		return c.json({
			isPlaying: false,
			title: null,
			artist: null,
			album: null,
			cover: null,
			trackUrl: null,
			listenedAt: null,
			profileUrl: `https://listenbrainz.org/user/${encodedUsername}/`,
		});
	} catch (error) {
		console.error('[ListenBrainz] Upstream fetch failed:', {
			name: error instanceof Error ? error.name : 'UnknownError',
			message: error instanceof Error ? error.message : String(error),
		});

		return c.json(
			{
				error: 'ListenBrainz upstream request failed',
			},
			502,
		);
	}
});

export default app;
