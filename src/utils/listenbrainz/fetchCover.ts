type ListenBrainzListen = {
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

type ITunesSearchResponse = {
	results?: Array<{
		artistName?: string;
		collectionName?: string;
		artworkUrl100?: string;
	}>;
};

const USER_AGENT = 'SamHacker-Website/1.0 (https://samhacker.xyz)';

const REQUEST_TIMEOUT = 5000;

/**
 * 將文字正規化，方便比對藝人及專輯名稱。
 */
function normalizeText(value: string): string {
	return value
		.normalize('NFKC')
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]/gu, '');
}

/**
 * 驗證圖片網址是否能正常取得。
 */
async function isValidImage(url: string): Promise<boolean> {
	try {
		const response = await fetch(url, {
			method: 'HEAD',
			redirect: 'follow',
			signal: AbortSignal.timeout(REQUEST_TIMEOUT),
		});

		return response.ok && response.headers.get('content-type')?.startsWith('image/') === true;
	} catch {
		return false;
	}
}

/**
 * 取得 Cover Art Archive 封面。
 */
async function fetchCoverFromCoverArtArchive(listen: ListenBrainzListen): Promise<string | null> {
	const mapping = listen.track_metadata?.mbid_mapping;

	if (!mapping) {
		return null;
	}

	const candidates: string[] = [];

	if (mapping.caa_id && mapping.caa_release_mbid && /^\d+$/.test(String(mapping.caa_id))) {
		candidates.push(`https://coverartarchive.org/release/${encodeURIComponent(mapping.caa_release_mbid)}/${mapping.caa_id}-250.jpg`);
	}

	if (mapping.release_mbid) {
		candidates.push(`https://coverartarchive.org/release/${encodeURIComponent(mapping.release_mbid)}/front-250`);
	}

	for (const url of candidates) {
		if (await isValidImage(url)) {
			console.info('[ListenBrainz] Cover found: Cover Art Archive');
			return url;
		}
	}

	return null;
}

/**
 * 透過 iTunes Search API 搜尋專輯封面。
 */
async function fetchCoverFromITunes(listen: ListenBrainzListen): Promise<string | null> {
	const metadata = listen.track_metadata;

	const artist = metadata?.artist_name;
	const album = metadata?.release_name;
	const title = metadata?.track_name;

	if (!artist || (!album && !title)) {
		return null;
	}

	const searchUrl = new URL('https://itunes.apple.com/search');

	searchUrl.search = new URLSearchParams({
		term: [artist, album ?? title ?? ''].join(' '),
		entity: 'album',
		limit: '10',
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
					'User-Agent': USER_AGENT,
				},
				signal: AbortSignal.timeout(REQUEST_TIMEOUT),
			});

			if (!response.ok) {
				console.warn('[ListenBrainz] iTunes request failed:', response.status);
				return null;
			}

			data = (await response.json()) as ITunesSearchResponse;

			await caches.default.put(
				cacheKey,
				new Response(JSON.stringify(data), {
					headers: {
						'Content-Type': 'application/json',
						'Cache-Control': 'public, max-age=86400',
					},
				}),
			);
		}

		const normalizedArtist = normalizeText(artist);
		const normalizedAlbum = normalizeText(album ?? title ?? '');

		const matched = data.results?.find((item) => {
			if (!item.artworkUrl100 || !item.artistName) {
				return false;
			}

			return normalizeText(item.artistName) === normalizedArtist && normalizeText(item.collectionName ?? '') === normalizedAlbum;
		});

		if (!matched?.artworkUrl100) {
			return null;
		}

		const cover = matched.artworkUrl100.replace(/100x100bb/, '600x600bb');

		console.info('[ListenBrainz] Cover found: iTunes');

		return cover;
	} catch (error) {
		console.error('[ListenBrainz] iTunes lookup failed:', error);
		return null;
	}
}

/**
 * 從 YouTube / YouTube Music 影片取得縮圖。
 */
async function fetchCoverFromYouTube(listen: ListenBrainzListen): Promise<string | null> {
	const additionalInfo = listen.track_metadata?.additional_info;

	const trackUrl = additionalInfo?.origin_url ?? additionalInfo?.track_url;

	if (typeof trackUrl !== 'string') {
		return null;
	}

	try {
		const url = new URL(trackUrl);

		const supportedHosts = ['music.youtube.com', 'youtube.com', 'www.youtube.com', 'youtu.be'];

		if (!supportedHosts.includes(url.hostname)) {
			return null;
		}

		const videoId = url.hostname === 'youtu.be' ? url.pathname.slice(1) : url.searchParams.get('v');

		if (!videoId || !/^[\w-]{11}$/.test(videoId)) {
			return null;
		}

		const thumbnail = `https://img.youtube.com/vi/${videoId}/hqdefault.jpg`;

		if (!(await isValidImage(thumbnail))) {
			return null;
		}

		console.info('[ListenBrainz] Cover found: YouTube');

		return thumbnail;
	} catch {
		return null;
	}
}

/**
 * 依序搜尋各個封面來源。
 *
 * 找到第一張有效封面後立即回傳，
 * 所有來源都失敗時回傳 null。
 */
export async function fetchCover(listen: ListenBrainzListen): Promise<string | null> {
	const providers = [
		{
			name: 'Cover Art Archive',
			fetch: fetchCoverFromCoverArtArchive,
		},
		{
			name: 'iTunes',
			fetch: fetchCoverFromITunes,
		},
		{
			name: 'YouTube',
			fetch: fetchCoverFromYouTube,
		},
	];

	for (const provider of providers) {
		try {
			const cover = await provider.fetch(listen);

			if (cover) {
				return cover;
			}

			console.debug(`[ListenBrainz] No cover found: ${provider.name}`);
		} catch (error) {
			console.error(`[ListenBrainz] Provider failed: ${provider.name}`, error);
		}
	}

	console.warn('[ListenBrainz] All cover providers exhausted');

	return null;
}

export default fetchCover;
