import { Hono } from 'hono';

import { cache } from '@/middleware/cache';
import type { AppEnv } from '@/types';
import fetchCover from '@/utils/listenbrainz/fetchCover';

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
		cover: await fetchCover(listen),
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
