import * as THREE from "three";

/*
  SETUP NOTES

  1. Go to https://developer.spotify.com/dashboard and create a Spotify app.
  2. In the app settings, add this page as a Redirect URI. For local testing,
     that is usually http://localhost:8000/ if you run:

       python3 -m http.server 8000

     If you open http://localhost:8000/index.html instead, add that exact URI.
  3. Paste your app Client ID into SPOTIFY_CLIENT_ID below. Do not paste or use
     a client secret in this browser-only project.
  4. Paste the same Redirect URI into SPOTIFY_REDIRECT_URI.
  5. Paste the playlist ID into SPOTIFY_PLAYLIST_ID. For playlist item access,
     Spotify currently requires the logged-in user to own the playlist or be a
     collaborator. Being able to view a public playlist is not enough.
  6. Spotify Premium is required for Web API playback control. The 3D carousel
     still works if playback is unavailable.
*/

// ============================================================
// 1. Config
// ============================================================

const SPOTIFY_CLIENT_ID = "ca17f52e3b0f41748aa58f7d44e20ea6";
const SPOTIFY_REDIRECT_URI = `${window.location.origin}${window.location.pathname}`;
const SPOTIFY_PLAYLIST_ID = "0MLG5LwaH3KkLLlpT2PloZ";

// Optional browser playback device. Leave this false for the simpler and more
// stable Web API control path that targets your already active Spotify device.
const SPOTIFY_USE_WEB_PLAYBACK_SDK = false;
const SPOTIFY_WEB_PLAYER_NAME = "Three.js Playlist Carousel";

const MAX_TRACKS_TO_RENDER = 100;
const TILE_SIZE = 2.35;
// One knob for the carousel ring size. Smaller values pull every tile closer
// to the center; larger values push the whole ring outward.
const CAROUSEL_RADIUS = 1.4;
// Spotify does not expose the exact "most played section" of each song through
// the public Web API. This starts playback near the likely hook/chorus area
// using the track duration and Spotify's `position_ms` playback option.
const HIGHLIGHT_START_RATIO = 0.38;
const HIGHLIGHT_MIN_START_MS = 25000;
const HIGHLIGHT_END_PADDING_MS = 40000;
const SELECTED_SCALE = 1.24;
const SELECTED_RISE = 0.95;
const SELECTED_OUTWARD_OFFSET = 2.2;
const ROTATION_DRAG_SENSITIVITY = 0.0085;
const ROTATION_DAMPING = 11;
const TILE_DAMPING = 10;

// Camera view. Edit these values to place the camera and choose what it faces.
const CAMERA_POSITION = { x: -4, y: 4.6, z: 5 };
const CAMERA_LOOK_AT = { x: 0, y: 0.5, z: 2 };

const TOKEN_STORAGE_KEY = "spotify_pkce_tokens";
const CODE_VERIFIER_KEY = "spotify_pkce_code_verifier";
const AUTH_STATE_KEY = "spotify_pkce_auth_state";

const SPOTIFY_AUTH_URL = "https://accounts.spotify.com/authorize";
const SPOTIFY_TOKEN_URL = "https://accounts.spotify.com/api/token";
const SPOTIFY_API_BASE = "https://api.spotify.com/v1";

const SPOTIFY_SCOPES = [
  "playlist-read-private",
  "playlist-read-collaborative",
  "user-read-playback-state",
  "user-modify-playback-state",
  ...(SPOTIFY_USE_WEB_PLAYBACK_SDK ? ["streaming"] : []),
];

// ============================================================
// Shared app state and DOM references
// ============================================================

const ui = {
  canvas: document.querySelector("#three-canvas"),
  loginState: document.querySelector("#login-state"),
  playlistStatus: document.querySelector("#playlist-status"),
  playbackStatus: document.querySelector("#playback-status"),
  playlistName: document.querySelector("#playlist-name"),
  selectedCount: document.querySelector("#selected-count"),
  trackTitle: document.querySelector("#track-title"),
  trackArtist: document.querySelector("#track-artist"),
  trackAlbum: document.querySelector("#track-album"),
  loginButton: document.querySelector("#login-button"),
  logoutButton: document.querySelector("#logout-button"),
  playButton: document.querySelector("#play-button"),
  playLabel: document.querySelector("#play-label"),
  pauseButton: document.querySelector("#pause-button"),
  prevButton: document.querySelector("#prev-button"),
  nextButton: document.querySelector("#next-button"),
  openButton: document.querySelector("#open-button"),
  refreshButton: document.querySelector("#refresh-button"),
};

const app = {
  tracks: [],
  hasSpotifyTracks: false,
  playlistName: "Playlist",
  selectedIndex: 0,
  committedSelectedIndex: 0,
  currentRotation: 0,
  targetRotation: 0,
  tileAngle: 0,
  radius: CAROUSEL_RADIUS,
  tiles: [],
  tileMeshes: [],
  isDraggingCarousel: false,
  dragStartX: 0,
  dragStartRotation: 0,
  dragStartIndex: 0,
  dragMoved: false,
  isLoadingPlaylist: false,
  isPlaying: false,
  cachedPlaybackDeviceId: null,
  webPlaybackDeviceId: null,
};

let scene;
let camera;
let renderer;
let carouselGroup;
let textureLoader;
let raycaster;
let pointerNdc;
let clock;
let tileGeometry;
let guideLine;
let refreshInFlight = null;
let spotifyPlayer = null;
let selectionPlaybackSyncTimer = null;
let selectionPlaybackSyncInFlight = false;
let selectionPlaybackSyncPending = false;

// ============================================================
// 2. Spotify Auth Helpers
// ============================================================

function isSpotifyConfigured() {
  return (
    Boolean(SPOTIFY_CLIENT_ID) &&
    Boolean(SPOTIFY_REDIRECT_URI) &&
    Boolean(SPOTIFY_PLAYLIST_ID) &&
    !SPOTIFY_CLIENT_ID.includes("PASTE_") &&
    !SPOTIFY_PLAYLIST_ID.includes("PASTE_")
  );
}

function readStoredToken() {
  try {
    const raw = localStorage.getItem(TOKEN_STORAGE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch (error) {
    console.warn("Could not parse stored Spotify token:", error);
    return null;
  }
}

function writeStoredToken(token) {
  localStorage.setItem(TOKEN_STORAGE_KEY, JSON.stringify(token));
}

function clearStoredAuth() {
  localStorage.removeItem(TOKEN_STORAGE_KEY);
  sessionStorage.removeItem(CODE_VERIFIER_KEY);
  sessionStorage.removeItem(AUTH_STATE_KEY);
}

function hasStoredLogin() {
  const token = readStoredToken();
  return Boolean(token?.accessToken || token?.refreshToken);
}

function saveTokenResponse(response, previousToken = null) {
  const expiresIn = Number(response.expires_in || 3600);
  const token = {
    accessToken: response.access_token || previousToken?.accessToken || "",
    refreshToken: response.refresh_token || previousToken?.refreshToken || "",
    tokenType: response.token_type || previousToken?.tokenType || "Bearer",
    scope: response.scope || previousToken?.scope || SPOTIFY_SCOPES.join(" "),
    expiresAt: Date.now() + expiresIn * 1000,
  };

  writeStoredToken(token);
  return token;
}

function generateRandomString(length = 64) {
  const possible =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~";
  const values = crypto.getRandomValues(new Uint8Array(length));
  return Array.from(values, (value) => possible[value % possible.length]).join("");
}

async function sha256(plainText) {
  const encoder = new TextEncoder();
  const data = encoder.encode(plainText);
  return crypto.subtle.digest("SHA-256", data);
}

function base64UrlEncode(buffer) {
  return btoa(String.fromCharCode(...new Uint8Array(buffer)))
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

async function createCodeChallenge(verifier) {
  const hashed = await sha256(verifier);
  return base64UrlEncode(hashed);
}

async function beginSpotifyLogin() {
  if (!isSpotifyConfigured()) {
    setPlaylistStatus("Set the Spotify config values in main.js first.", "warn");
    return;
  }

  // PKCE replaces the need for a browser-stored client secret. The verifier
  // stays in sessionStorage for this one login round trip, and Spotify receives
  // only the SHA-256 challenge.
  const verifier = generateRandomString();
  const challenge = await createCodeChallenge(verifier);
  const state = generateRandomString(32);

  sessionStorage.setItem(CODE_VERIFIER_KEY, verifier);
  sessionStorage.setItem(AUTH_STATE_KEY, state);

  const authUrl = new URL(SPOTIFY_AUTH_URL);
  authUrl.search = new URLSearchParams({
    client_id: SPOTIFY_CLIENT_ID,
    response_type: "code",
    redirect_uri: SPOTIFY_REDIRECT_URI,
    scope: SPOTIFY_SCOPES.join(" "),
    state,
    code_challenge_method: "S256",
    code_challenge: challenge,
  }).toString();

  window.location.assign(authUrl.toString());
}

async function handleSpotifyRedirectCallback() {
  const url = new URL(window.location.href);
  const code = url.searchParams.get("code");
  const error = url.searchParams.get("error");
  const errorDescription = url.searchParams.get("error_description");
  const returnedState = url.searchParams.get("state");

  if (!code && !error) {
    return false;
  }

  removeSpotifyParamsFromUrl(url);

  if (error) {
    setPlaylistStatus(
      `Spotify authorization failed: ${errorDescription || error}`,
      "error",
    );
    return false;
  }

  const storedState = sessionStorage.getItem(AUTH_STATE_KEY);
  if (!storedState || storedState !== returnedState) {
    clearStoredAuth();
    setPlaylistStatus("Spotify authorization failed: state did not match.", "error");
    return false;
  }

  try {
    await exchangeCodeForToken(code);
    sessionStorage.removeItem(CODE_VERIFIER_KEY);
    sessionStorage.removeItem(AUTH_STATE_KEY);
    setPlaylistStatus("Spotify login complete. Loading playlist...", "ok");
    return true;
  } catch (tokenError) {
    clearStoredAuth();
    setPlaylistStatus(`Token exchange failed: ${formatError(tokenError)}`, "error");
    return false;
  }
}

function removeSpotifyParamsFromUrl(url) {
  [
    "code",
    "state",
    "error",
    "error_description",
  ].forEach((name) => url.searchParams.delete(name));

  const cleanUrl =
    url.pathname + (url.searchParams.toString() ? `?${url.searchParams}` : "") + url.hash;
  window.history.replaceState({}, document.title, cleanUrl);
}

async function exchangeCodeForToken(code) {
  const verifier = sessionStorage.getItem(CODE_VERIFIER_KEY);
  if (!verifier) {
    throw new Error("Missing PKCE code verifier. Start login again.");
  }

  const response = await fetch(SPOTIFY_TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      client_id: SPOTIFY_CLIENT_ID,
      grant_type: "authorization_code",
      code,
      redirect_uri: SPOTIFY_REDIRECT_URI,
      code_verifier: verifier,
    }),
  });

  const body = await response.json();
  if (!response.ok) {
    throw new Error(body.error_description || body.error || "Unknown token error");
  }

  return saveTokenResponse(body);
}

async function getValidAccessToken({ forceRefresh = false } = {}) {
  const token = readStoredToken();

  if (!token) {
    throw new Error("Log in with Spotify first.");
  }

  // Refresh one minute early so an API request does not start with a token that
  // expires while the network request is in flight.
  const expiresSoon = Date.now() > token.expiresAt - 60_000;
  if (!forceRefresh && token.accessToken && !expiresSoon) {
    return token.accessToken;
  }

  if (!token.refreshToken) {
    clearStoredAuth();
    throw new Error("Spotify session expired. Log in again.");
  }

  if (!refreshInFlight) {
    refreshInFlight = refreshAccessToken(token).finally(() => {
      refreshInFlight = null;
    });
  }

  const refreshed = await refreshInFlight;
  return refreshed.accessToken;
}

async function refreshAccessToken(previousToken) {
  const response = await fetch(SPOTIFY_TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: previousToken.refreshToken,
      client_id: SPOTIFY_CLIENT_ID,
    }),
  });

  const body = await response.json();

  if (!response.ok) {
    if (body.error === "invalid_grant") {
      clearStoredAuth();
    }
    throw new Error(body.error_description || body.error || "Token refresh failed");
  }

  return saveTokenResponse(body, previousToken);
}

function logOut() {
  clearStoredAuth();
  app.hasSpotifyTracks = false;
  app.isPlaying = false;
  app.playlistName = "Playlist";
  app.cachedPlaybackDeviceId = null;
  app.webPlaybackDeviceId = null;

  if (spotifyPlayer) {
    spotifyPlayer.disconnect();
    spotifyPlayer = null;
  }

  createCarousel(makeDemoTracks(), { hasSpotifyTracks: false });
  setPlaylistStatus("Signed out. Demo tiles are still available.", "warn");
  setPlaybackStatus("Playback idle.", "neutral");
  updateUi();
}

// ============================================================
// 3. Spotify API Helpers
// ============================================================

class SpotifyApiError extends Error {
  constructor(message, status, body) {
    super(message);
    this.name = "SpotifyApiError";
    this.status = status;
    this.body = body;
    this.reason = body?.error?.reason || body?.reason || "";
  }
}

async function spotifyFetch(path, options = {}, retryOnUnauthorized = true) {
  const accessToken = await getValidAccessToken();
  const response = await fetch(`${SPOTIFY_API_BASE}${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      ...(options.headers || {}),
    },
  });

  // A 401 can happen if Spotify invalidates the access token before our local
  // expiry time. Refresh once, then retry the original request.
  if (response.status === 401 && retryOnUnauthorized) {
    await getValidAccessToken({ forceRefresh: true });
    return spotifyFetch(path, options, false);
  }

  if (response.status === 204) {
    return null;
  }

  const contentType = response.headers.get("content-type") || "";
  const body = contentType.includes("application/json")
    ? await response.json()
    : await response.text();

  if (!response.ok) {
    throw new SpotifyApiError(extractSpotifyErrorMessage(body), response.status, body);
  }

  return body;
}

function extractSpotifyErrorMessage(body) {
  if (typeof body === "string") {
    return body || "Spotify API request failed";
  }

  return (
    body?.error?.message ||
    body?.error_description ||
    body?.error ||
    "Spotify API request failed"
  );
}

async function fetchPlaylistTracks() {
  const tracks = [];
  const diagnostics = {
    totalItemsSeen: 0,
    skippedNullTrack: 0,
    skippedLocal: 0,
    skippedEpisode: 0,
    skippedNonTrack: 0,
    skippedMissingUri: 0,
    skippedOther: 0,
    sampleSkipped: null,
  };
  const limit = 50;
  let offset = 0;
  let total = null;

  while (tracks.length < MAX_TRACKS_TO_RENDER) {
    // Use the full playlist item payload while prototyping. A restrictive
    // `fields` filter can hide nested track data for some playlist responses,
    // which makes valid playlists look empty.
    const params = new URLSearchParams({
      limit: String(Math.min(limit, MAX_TRACKS_TO_RENDER - tracks.length)),
      offset: String(offset),
      market: "from_token",
    });

    const page = await spotifyFetch(
      `/playlists/${encodeURIComponent(SPOTIFY_PLAYLIST_ID)}/items?${params}`,
    );

    total = page.total;

    for (const item of page.items || []) {
      diagnostics.totalItemsSeen += 1;
      const track = normalizePlaylistTrack(item, diagnostics);
      if (track) {
        tracks.push(track);
      }
    }

    if (!page.next || !page.items?.length || tracks.length >= MAX_TRACKS_TO_RENDER) {
      break;
    }

    offset += limit;
  }

  return {
    tracks,
    total: total ?? tracks.length,
    capped: tracks.length >= MAX_TRACKS_TO_RENDER,
    diagnostics,
  };
}

async function fetchPlaylistMetadata() {
  return spotifyFetch(
    `/playlists/${encodeURIComponent(SPOTIFY_PLAYLIST_ID)}?fields=name`,
  );
}

function normalizePlaylistTrack(item, diagnostics) {
  const track = getPlaylistContentItem(item);

  if (!track) {
    recordSkippedPlaylistItem(diagnostics, "skippedNullTrack", item);
    return null;
  }

  const trackUri = track.uri || (track.id ? `spotify:track:${track.id}` : "");

  if (item?.is_local || trackUri.startsWith("spotify:local:")) {
    recordSkippedPlaylistItem(diagnostics, "skippedLocal", item);
    return null;
  }

  if (track.type === "episode" || trackUri.startsWith("spotify:episode:")) {
    recordSkippedPlaylistItem(diagnostics, "skippedEpisode", item);
    return null;
  }

  if (!trackUri) {
    recordSkippedPlaylistItem(diagnostics, "skippedMissingUri", item);
    return null;
  }

  if (track.type && track.type !== "track") {
    recordSkippedPlaylistItem(diagnostics, "skippedNonTrack", item);
    return null;
  }

  if (!trackUri.startsWith("spotify:track:")) {
    recordSkippedPlaylistItem(diagnostics, "skippedOther", item);
    return null;
  }

  const artists = (track.artists || []).map((artist) => artist.name).filter(Boolean);
  const images = track.album?.images || [];

  return {
    name: track.name || "Untitled track",
    artists: artists.length ? artists : ["Unknown artist"],
    albumName: track.album?.name || "Unknown album",
    coverUrl: chooseAlbumImage(images),
    uri: trackUri,
    externalUrl: track.external_urls?.spotify || spotifyUrlFromTrackUri(trackUri),
    durationMs: Number.isFinite(track.duration_ms) ? track.duration_ms : 0,
  };
}

function getPlaylistContentItem(playlistItem) {
  // The current /playlists/{id}/items endpoint returns the playable content as
  // `item`. Older/deprecated playlist responses used `track`, so support both.
  return playlistItem?.item || playlistItem?.track || null;
}

function spotifyUrlFromTrackUri(uri) {
  const trackId = uri?.startsWith("spotify:track:") ? uri.split(":")[2] : "";
  return trackId ? `https://open.spotify.com/track/${trackId}` : "";
}

function recordSkippedPlaylistItem(diagnostics, reason, item) {
  diagnostics[reason] += 1;

  if (!diagnostics.sampleSkipped) {
    const contentItem = getPlaylistContentItem(item);

    diagnostics.sampleSkipped = {
      reason,
      isLocal: Boolean(item?.is_local),
      type: contentItem?.type || "(missing type)",
      name: contentItem?.name || "(missing name)",
      uri: contentItem?.uri || "(missing uri)",
    };
  }
}

function chooseAlbumImage(images) {
  if (!images.length) {
    return "";
  }

  const mediumImage =
    images.find((image) => image.width >= 300 && image.width <= 700) || images[0];
  return mediumImage.url || "";
}

async function loadPlaylistFromSpotify() {
  if (!isSpotifyConfigured()) {
    setPlaylistStatus("Set the Spotify config values in main.js first.", "warn");
    updateUi();
    return;
  }

  if (!hasStoredLogin()) {
    setPlaylistStatus("Log in with Spotify to load the configured playlist.", "warn");
    updateUi();
    return;
  }

  app.isLoadingPlaylist = true;
  setPlaylistStatus("Loading playlist tracks...", "neutral");
  updateUi();

  try {
    const [metadata, result] = await Promise.all([
      fetchPlaylistMetadata().catch(() => null),
      fetchPlaylistTracks(),
    ]);
    app.playlistName = metadata?.name || "Spotify Playlist";

    if (!result.tracks.length) {
      app.hasSpotifyTracks = false;
      createCarousel(makeDemoTracks(), { hasSpotifyTracks: false });
      setPlaylistStatus(formatNoPlayableTracksMessage(result), "warn");
      return;
    }

    createCarousel(result.tracks, { hasSpotifyTracks: true });

    const capText = result.capped
      ? ` Showing the first ${MAX_TRACKS_TO_RENDER}.`
      : "";
    setPlaylistStatus(
      `Loaded ${result.tracks.length} playable track${
        result.tracks.length === 1 ? "" : "s"
      }.${capText}`,
      "ok",
    );

    await refreshPlaybackState();
  } catch (error) {
    app.hasSpotifyTracks = false;
    createCarousel(makeDemoTracks(), { hasSpotifyTracks: false });
    console.error("Playlist fetch failed:", error);
    setPlaylistStatus(`Playlist fetch failed: ${formatPlaylistFetchError(error)}`, "error");
  } finally {
    app.isLoadingPlaylist = false;
    updateUi();
  }
}

async function refreshPlaybackState() {
  if (!hasStoredLogin()) {
    return;
  }

  try {
    const state = await spotifyFetch("/me/player");
    app.isPlaying = Boolean(state?.is_playing);
    rememberPlaybackDevice(state?.device);
    updateUi();
  } catch (error) {
    console.warn("Could not read playback state:", error);
  }
}

// ============================================================
// 4. Three.js Setup
// ============================================================

function initThree() {
  scene = new THREE.Scene();
  scene.background = new THREE.Color(0x08090b);
  scene.fog = new THREE.Fog(0x08090b, 18, 64);

  camera = new THREE.PerspectiveCamera(
    45,
    window.innerWidth / window.innerHeight,
    0.1,
    200,
  );
  applyCameraView();

  renderer = new THREE.WebGLRenderer({
    canvas: ui.canvas,
    antialias: true,
  });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.outputColorSpace = THREE.SRGBColorSpace;

  textureLoader = new THREE.TextureLoader();
  textureLoader.setCrossOrigin("anonymous");

  raycaster = new THREE.Raycaster();
  pointerNdc = new THREE.Vector2();
  clock = new THREE.Clock();
  tileGeometry = new THREE.PlaneGeometry(TILE_SIZE, TILE_SIZE);

  carouselGroup = new THREE.Group();
  scene.add(carouselGroup);

  const ambientLight = new THREE.AmbientLight(0xffffff, 1.5);
  scene.add(ambientLight);

  const keyLight = new THREE.DirectionalLight(0xffffff, 2.4);
  keyLight.position.set(7, 12, 9);
  scene.add(keyLight);

  const rimLight = new THREE.DirectionalLight(0x7aa8ff, 1.1);
  rimLight.position.set(-10, 6, -8);
  scene.add(rimLight);

  window.addEventListener("resize", onWindowResize);
}

function onWindowResize() {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
  applyCameraView();
}

function applyCameraView() {
  camera.position.set(CAMERA_POSITION.x, CAMERA_POSITION.y, CAMERA_POSITION.z);
  camera.lookAt(CAMERA_LOOK_AT.x, CAMERA_LOOK_AT.y, CAMERA_LOOK_AT.z);
}

function updateCircularGuide(radius) {
  if (guideLine) {
    scene.remove(guideLine);
    guideLine.geometry.dispose();
    guideLine.material.dispose();
  }

  const points = [];
  const segments = 160;

  for (let index = 0; index < segments; index += 1) {
    const angle = (index / segments) * Math.PI * 2;
    points.push(
      new THREE.Vector3(Math.sin(angle) * radius, 0.02, Math.cos(angle) * radius),
    );
  }

  const geometry = new THREE.BufferGeometry().setFromPoints(points);
  const material = new THREE.LineBasicMaterial({
    color: 0x1ed760,
    transparent: true,
    opacity: 0.28,
  });

  guideLine = new THREE.LineLoop(geometry, material);
  scene.add(guideLine);
}

// ============================================================
// 5. Carousel Creation
// ============================================================

function makeDemoTracks(count = 18) {
  return Array.from({ length: count }, (_, index) => ({
    name: `Demo Track ${String(index + 1).padStart(2, "0")}`,
    artists: ["3D Preview"],
    albumName: "Local fallback tiles",
    coverUrl: "",
    uri: "",
    externalUrl: "",
    durationMs: 180000,
  }));
}

function createCarousel(tracks, { hasSpotifyTracks }) {
  clearSelectionPlaybackSyncQueue();
  clearCarousel();

  const initialIndex = getRandomTrackIndex(tracks.length);

  app.tracks = tracks;
  app.hasSpotifyTracks = hasSpotifyTracks;
  app.selectedIndex = initialIndex;
  app.committedSelectedIndex = initialIndex;
  app.tileAngle = tracks.length ? (Math.PI * 2) / tracks.length : 0;
  app.radius = CAROUSEL_RADIUS;
  app.targetRotation = tracks.length ? rotationForIndexNear(initialIndex, 0) : 0;
  app.currentRotation = app.targetRotation;

  tracks.forEach((track, index) => {
    const angle = index * app.tileAngle;
    const tile = createAlbumTile(track, index, angle);
    carouselGroup.add(tile);
    app.tiles.push(tile);
  });

  updateCircularGuide(app.radius);
  applyCameraView();
  updateSelectedIndexFromRotation(app.targetRotation);
  updateUi();
}

function getRandomTrackIndex(trackCount) {
  return trackCount ? Math.floor(Math.random() * trackCount) : 0;
}

function clearCarousel() {
  for (const tile of app.tiles) {
    carouselGroup.remove(tile);
    tile.traverse((object) => {
      if (!object.isMesh) {
        return;
      }

      const materials = Array.isArray(object.material)
        ? object.material
        : [object.material];

      for (const material of materials) {
        material.userData.disposed = true;
        if (material.map) {
          material.map.dispose();
        }
        material.dispose();
      }
    });
  }

  app.tiles = [];
  app.tileMeshes = [];
}

function createAlbumTile(track, index, angle) {
  const tile = new THREE.Group();
  tile.userData.index = index;
  tile.userData.baseAngle = angle;
  tile.userData.currentY = 0;
  tile.userData.currentScale = 1;
  tile.userData.currentOffset = 0;

  const fallbackTexture = createFallbackTexture(track, index);
  const material = new THREE.MeshStandardMaterial({
    map: fallbackTexture,
    color: 0xffffff,
    roughness: 0.68,
    metalness: 0.02,
    side: THREE.DoubleSide,
    emissive: 0xffffff,
    emissiveIntensity: 0,
  });

  const mesh = new THREE.Mesh(tileGeometry, material);
  mesh.userData.tileIndex = index;
  mesh.userData.isAlbumTile = true;
  tile.add(mesh);

  // Each tile sits on the circle and rotates so its local +Z face points inward
  // toward the center of the carousel.
  tile.position.set(Math.sin(angle) * app.radius, 0, Math.cos(angle) * app.radius);
  tile.rotation.y = angle - Math.PI/2;

  app.tileMeshes.push(mesh);
  loadAlbumCoverIfAvailable(track, material);

  return tile;
}

function createFallbackTexture(track, index) {
  const size = 512;
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d");
  canvas.width = size;
  canvas.height = size;

  const palettes = [
    ["#17211c", "#1ed760"],
    ["#151c2b", "#6aa8ff"],
    ["#251922", "#ff7aa5"],
    ["#272114", "#ffca6b"],
    ["#181920", "#a78bfa"],
  ];
  const [base, accent] = palettes[index % palettes.length];

  context.fillStyle = base;
  context.fillRect(0, 0, size, size);

  const gradient = context.createLinearGradient(0, 0, size, size);
  gradient.addColorStop(0, accent);
  gradient.addColorStop(1, "rgba(255,255,255,0)");
  context.globalAlpha = 0.72;
  context.fillStyle = gradient;
  context.fillRect(0, 0, size, size);
  context.globalAlpha = 1;

  context.strokeStyle = "rgba(255,255,255,0.15)";
  context.lineWidth = 2;
  for (let offset = -size; offset < size * 2; offset += 42) {
    context.beginPath();
    context.moveTo(offset, size);
    context.lineTo(offset + size, 0);
    context.stroke();
  }

  context.fillStyle = "rgba(0,0,0,0.28)";
  context.fillRect(0, size - 150, size, 150);

  context.fillStyle = "#ffffff";
  context.font = "700 34px system-ui, sans-serif";
  context.textBaseline = "top";
  wrapCanvasText(context, track.name || "No album art", 34, size - 128, size - 68, 38, 2);

  context.fillStyle = "rgba(255,255,255,0.72)";
  context.font = "500 24px system-ui, sans-serif";
  wrapCanvasText(
    context,
    track.artists?.join(", ") || "Missing artwork",
    34,
    size - 48,
    size - 68,
    30,
    1,
  );

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.needsUpdate = true;
  return texture;
}

function wrapCanvasText(context, text, x, y, maxWidth, lineHeight, maxLines) {
  const words = String(text).split(" ");
  let line = "";
  let lineCount = 0;

  for (const word of words) {
    const testLine = line ? `${line} ${word}` : word;
    const isTooWide = context.measureText(testLine).width > maxWidth;

    if (isTooWide && line) {
      context.fillText(line, x, y + lineCount * lineHeight);
      line = word;
      lineCount += 1;

      if (lineCount >= maxLines) {
        return;
      }
    } else {
      line = testLine;
    }
  }

  if (line && lineCount < maxLines) {
    context.fillText(line, x, y + lineCount * lineHeight);
  }
}

function loadAlbumCoverIfAvailable(track, material) {
  if (!track.coverUrl) {
    return;
  }

  textureLoader.load(
    track.coverUrl,
    (texture) => {
      if (material.userData.disposed) {
        texture.dispose();
        return;
      }

      texture.colorSpace = THREE.SRGBColorSpace;
      texture.anisotropy = renderer.capabilities.getMaxAnisotropy();
      const oldMap = material.map;
      material.map = texture;
      material.needsUpdate = true;

      if (oldMap) {
        oldMap.dispose();
      }
    },
    undefined,
    () => {
      console.warn("Album art failed to load:", track.coverUrl);
    },
  );
}

// ============================================================
// 6. Carousel Interaction
// ============================================================

function bindInteractionEvents() {
  renderer.domElement.addEventListener("pointerdown", onPointerDown);
  renderer.domElement.addEventListener("pointermove", onPointerMove);
  renderer.domElement.addEventListener("pointerup", onPointerUp);
  renderer.domElement.addEventListener("pointercancel", onPointerUp);
  window.addEventListener("keydown", onKeyDown);
}

function onPointerDown(event) {
  const hit = getTileHit(event);

  if (!hit) {
    return;
  }

  app.isDraggingCarousel = true;
  app.dragStartX = event.clientX;
  app.dragStartRotation = app.targetRotation;
  app.dragStartIndex = hit.object.userData.tileIndex;
  app.dragMoved = false;

  renderer.domElement.setPointerCapture(event.pointerId);
  renderer.domElement.style.cursor = "grabbing";
}

function onPointerMove(event) {
  if (!app.isDraggingCarousel) {
    return;
  }

  const deltaX = event.clientX - app.dragStartX;
  if (Math.abs(deltaX) > 4) {
    app.dragMoved = true;
  }

  app.targetRotation = app.dragStartRotation + deltaX * ROTATION_DRAG_SENSITIVITY;
  updateSelectedIndexFromRotation(app.targetRotation);
}

function onPointerUp(event) {
  if (!app.isDraggingCarousel) {
    return;
  }

  app.isDraggingCarousel = false;
  renderer.domElement.style.cursor = "";

  if (renderer.domElement.hasPointerCapture(event.pointerId)) {
    renderer.domElement.releasePointerCapture(event.pointerId);
  }

  if (!app.dragMoved && Number.isInteger(app.dragStartIndex)) {
    snapToIndex(app.dragStartIndex);
  } else {
    snapToNearestTile();
  }
}

function getTileHit(event) {
  const rect = renderer.domElement.getBoundingClientRect();
  pointerNdc.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
  pointerNdc.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
  raycaster.setFromCamera(pointerNdc, camera);
  const hits = raycaster.intersectObjects(app.tileMeshes, false);
  return hits[0] || null;
}

function onKeyDown(event) {
  const activeTag = document.activeElement?.tagName;
  if (["INPUT", "TEXTAREA", "SELECT", "BUTTON", "A"].includes(activeTag)) {
    return;
  }

  if (event.key === "ArrowLeft") {
    event.preventDefault();
    selectPrevious();
  }

  if (event.key === "ArrowRight") {
    event.preventDefault();
    selectNext();
  }

  if (event.key === " ") {
    event.preventDefault();
    togglePlayPauseSelected();
  }
}

function selectPrevious() {
  if (!app.tracks.length) {
    return;
  }

  snapToIndex(mod(app.selectedIndex - 1, app.tracks.length));
}

function selectNext() {
  if (!app.tracks.length) {
    return;
  }

  snapToIndex(mod(app.selectedIndex + 1, app.tracks.length));
}

function snapToNearestTile() {
  if (!app.tracks.length) {
    return;
  }

  const nearestIndex = selectedIndexFromRotation(app.targetRotation);
  snapToIndex(nearestIndex);
}

function snapToIndex(index) {
  if (!app.tracks.length) {
    return;
  }

  const wrappedIndex = mod(index, app.tracks.length);
  const selectionChanged = wrappedIndex !== app.committedSelectedIndex;
  app.selectedIndex = wrappedIndex;
  app.committedSelectedIndex = wrappedIndex;
  // Keep the snap target close to the current rotation so selecting item 0 from
  // item 99 does not spin through a full circle unnecessarily.
  app.targetRotation = rotationForIndexNear(wrappedIndex, app.targetRotation);
  updateUi();

  if (selectionChanged) {
    queueSelectedTrackPlaybackSync();
  }
}

function selectedIndexFromRotation(rotation) {
  if (!app.tracks.length || !app.tileAngle) {
    return 0;
  }

  return mod(-Math.round(rotation / app.tileAngle), app.tracks.length);
}

function rotationForIndexNear(index, nearRotation) {
  const baseRotation = -index * app.tileAngle;
  const fullTurn = Math.PI * 2;
  const turnOffset = Math.round((nearRotation - baseRotation) / fullTurn) * fullTurn;
  return baseRotation + turnOffset;
}

function updateSelectedIndexFromRotation(rotation) {
  const nextIndex = selectedIndexFromRotation(rotation);

  if (nextIndex !== app.selectedIndex) {
    app.selectedIndex = nextIndex;
    updateUi();
  }
}

// ============================================================
// 7. Playback Controls
// ============================================================

async function playSelectedTrack() {
  const track = app.tracks[app.selectedIndex];

  if (!app.hasSpotifyTracks || !track?.uri) {
    setPlaybackStatus("Load a Spotify playlist before starting playback.", "warn");
    return;
  }

  try {
    await startSpotifyTrack(track);
  } catch (error) {
    handlePlaybackError(error);
  }
}

async function startSpotifyTrack(track) {
  let deviceQuery = getPlaybackDeviceQuery();
  if (!deviceQuery) {
    deviceQuery = await resolvePlaybackDeviceQuery();
  }

  if (deviceQuery === null) {
    return false;
  }

  try {
    await sendPlayRequest(track, deviceQuery);
  } catch (error) {
    if (!isNoActiveDeviceError(error)) {
      throw error;
    }

    app.cachedPlaybackDeviceId = null;
    const freshDeviceQuery = await resolvePlaybackDeviceQuery();
    if (freshDeviceQuery === null) {
      return false;
    }

    await sendPlayRequest(track, freshDeviceQuery);
  }

  app.isPlaying = true;
  setPlaybackStatus(`Playing: ${track.name}`, "ok");
  updateUi();
  return true;
}

async function sendPlayRequest(track, deviceQuery) {
  await spotifyFetch(`/me/player/play${deviceQuery}`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      uris: [track.uri],
      position_ms: getHighlightStartMs(track),
    }),
  });
}

function getHighlightStartMs(track) {
  const durationMs = Number(track?.durationMs) || 0;

  if (durationMs <= HIGHLIGHT_MIN_START_MS + HIGHLIGHT_END_PADDING_MS) {
    return 0;
  }

  const likelyHookStart = Math.round(durationMs * HIGHLIGHT_START_RATIO);
  const preferredStart = Math.max(HIGHLIGHT_MIN_START_MS, likelyHookStart);
  const latestSafeStart = Math.max(0, durationMs - HIGHLIGHT_END_PADDING_MS);

  return clamp(preferredStart, 0, latestSafeStart);
}

async function pausePlayback() {
  try {
    await spotifyFetch(`/me/player/pause${getPlaybackDeviceQuery()}`, {
      method: "PUT",
    });

    app.isPlaying = false;
    setPlaybackStatus("Playback paused.", "neutral");
    updateUi();
  } catch (error) {
    handlePlaybackError(error);
  }
}

async function togglePlayPauseSelected() {
  await refreshPlaybackState();

  if (app.isPlaying) {
    await pausePlayback();
  } else {
    await playSelectedTrack();
  }
}

function queueSelectedTrackPlaybackSync() {
  if (!app.hasSpotifyTracks) {
    return;
  }

  selectionPlaybackSyncPending = true;
  window.clearTimeout(selectionPlaybackSyncTimer);
  selectionPlaybackSyncTimer = window.setTimeout(runSelectedTrackPlaybackSync, 260);
}

function clearSelectionPlaybackSyncQueue() {
  window.clearTimeout(selectionPlaybackSyncTimer);
  selectionPlaybackSyncTimer = null;
  selectionPlaybackSyncPending = false;
}

async function runSelectedTrackPlaybackSync() {
  if (selectionPlaybackSyncInFlight) {
    return;
  }

  selectionPlaybackSyncInFlight = true;

  try {
    while (selectionPlaybackSyncPending) {
      selectionPlaybackSyncPending = false;

      if (!app.isPlaying) {
        continue;
      }

      const track = app.tracks[app.committedSelectedIndex];
      if (!track?.uri) {
        continue;
      }

      await startSpotifyTrack(track);
    }
  } catch (error) {
    handlePlaybackError(error);
  } finally {
    selectionPlaybackSyncInFlight = false;

    if (selectionPlaybackSyncPending) {
      runSelectedTrackPlaybackSync();
    }
  }
}

function openSelectedTrackInSpotify() {
  const track = app.tracks[app.selectedIndex];

  if (!track?.externalUrl) {
    setPlaybackStatus("The selected item does not have a Spotify URL.", "warn");
    return;
  }

  window.open(track.externalUrl, "_blank", "noopener,noreferrer");
}

function getPlaybackDeviceQuery() {
  if (SPOTIFY_USE_WEB_PLAYBACK_SDK && app.webPlaybackDeviceId) {
    return `?device_id=${encodeURIComponent(app.webPlaybackDeviceId)}`;
  }

  if (app.cachedPlaybackDeviceId) {
    return `?device_id=${encodeURIComponent(app.cachedPlaybackDeviceId)}`;
  }

  return "";
}

async function resolvePlaybackDeviceQuery() {
  const sdkDeviceQuery = getPlaybackDeviceQuery();
  if (sdkDeviceQuery) {
    return sdkDeviceQuery;
  }

  const playbackState = await readCurrentPlaybackState();
  const activeDevice = playbackState?.device;

  if (activeDevice && !activeDevice.is_restricted) {
    return rememberPlaybackDevice(activeDevice);
  }

  const devicesResponse = await spotifyFetch("/me/player/devices");
  const devices = (devicesResponse?.devices || []).filter(
    (device) => device.id && !device.is_restricted,
  );

  if (!devices.length) {
    setPlaybackStatus(
      "No Spotify device is available. Open Spotify on desktop, web, or mobile, keep it open, then try again.",
      "warn",
    );
    updateUi();
    return null;
  }

  const device = devices.find((candidate) => candidate.is_active) || devices[0];

  if (!device.is_active) {
    setPlaybackStatus(`Connecting to ${device.name || "Spotify device"}...`, "neutral");
    updateUi();

    await spotifyFetch("/me/player", {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        device_ids: [device.id],
        play: false,
      }),
    });

    await wait(450);
  }

  return rememberPlaybackDevice(device);
}

function rememberPlaybackDevice(device) {
  if (!device || device.is_restricted) {
    return "";
  }

  if (device.id) {
    app.cachedPlaybackDeviceId = device.id;
    return `?device_id=${encodeURIComponent(device.id)}`;
  }

  return "";
}

async function readCurrentPlaybackState() {
  try {
    return await spotifyFetch("/me/player");
  } catch (error) {
    if (isNoActiveDeviceError(error)) {
      return null;
    }

    throw error;
  }
}

function wait(ms) {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

function handlePlaybackError(error) {
  if (isNoActiveDeviceError(error)) {
    setPlaybackStatus(
      "No active Spotify device found. Open Spotify on desktop, web, or mobile, start any track, then try again.",
      "warn",
    );
  } else if (error.status === 403) {
    setPlaybackStatus(
      "Playback control failed. Spotify Premium is required for this endpoint.",
      "error",
    );
  } else {
    setPlaybackStatus(`Playback failed: ${formatError(error)}`, "error");
  }

  updateUi();
}

function isNoActiveDeviceError(error) {
  const message = formatError(error).toLowerCase();
  return (
    error.status === 404 ||
    error.reason === "NO_ACTIVE_DEVICE" ||
    message.includes("no active device") ||
    message.includes("device not found")
  );
}

async function setupOptionalWebPlaybackSdk() {
  if (!SPOTIFY_USE_WEB_PLAYBACK_SDK || !hasStoredLogin()) {
    return;
  }

  if (window.Spotify?.Player) {
    createSpotifyWebPlayer();
    return;
  }

  const sdkReady = new Promise((resolve) => {
    window.onSpotifyWebPlaybackSDKReady = resolve;
  });

  if (!document.querySelector('script[src="https://sdk.scdn.co/spotify-player.js"]')) {
    const script = document.createElement("script");
    script.src = "https://sdk.scdn.co/spotify-player.js";
    script.async = true;
    document.body.appendChild(script);
  }

  await sdkReady;
  createSpotifyWebPlayer();
}

function createSpotifyWebPlayer() {
  spotifyPlayer = new Spotify.Player({
    name: SPOTIFY_WEB_PLAYER_NAME,
    getOAuthToken: async (callback) => {
      callback(await getValidAccessToken());
    },
    volume: 0.8,
  });

  spotifyPlayer.addListener("ready", ({ device_id }) => {
    app.webPlaybackDeviceId = device_id;
    setPlaybackStatus("Browser Spotify playback device is ready.", "ok");
    updateUi();
  });

  spotifyPlayer.addListener("not_ready", ({ device_id }) => {
    if (app.webPlaybackDeviceId === device_id) {
      app.webPlaybackDeviceId = null;
    }
    setPlaybackStatus("Browser Spotify playback device disconnected.", "warn");
    updateUi();
  });

  spotifyPlayer.addListener("initialization_error", ({ message }) => {
    setPlaybackStatus(`Web Playback SDK init failed: ${message}`, "error");
  });

  spotifyPlayer.addListener("authentication_error", ({ message }) => {
    setPlaybackStatus(`Web Playback SDK auth failed: ${message}`, "error");
  });

  spotifyPlayer.addListener("account_error", ({ message }) => {
    setPlaybackStatus(`Web Playback SDK account error: ${message}`, "error");
  });

  spotifyPlayer.connect();
}

// ============================================================
// 8. UI Updates
// ============================================================

function bindUiEvents() {
  ui.loginButton.addEventListener("click", beginSpotifyLogin);
  ui.logoutButton.addEventListener("click", logOut);
  ui.playButton.addEventListener("click", togglePlayPauseSelected);
  ui.pauseButton.addEventListener("click", pausePlayback);
  ui.prevButton.addEventListener("click", selectPrevious);
  ui.nextButton.addEventListener("click", selectNext);
  ui.openButton.addEventListener("click", openSelectedTrackInSpotify);
  ui.refreshButton.addEventListener("click", loadPlaylistFromSpotify);
}

function setPlaylistStatus(message, type = "neutral") {
  ui.playlistStatus.textContent = message;
  setStatusClass(ui.playlistStatus, type);
}

function setPlaybackStatus(message, type = "neutral") {
  ui.playbackStatus.textContent = message;
  setStatusClass(ui.playbackStatus, type);
}

function setStatusClass(element, type) {
  element.classList.remove("ok", "warn", "error");

  if (["ok", "warn", "error"].includes(type)) {
    element.classList.add(type);
  }
}

function updateUi() {
  const loggedIn = hasStoredLogin();
  const configured = isSpotifyConfigured();
  const track = app.tracks[app.selectedIndex];
  const hasTracks = app.tracks.length > 0;
  const hasSpotifyTrack = app.hasSpotifyTracks && Boolean(track?.uri);
  const ready = loggedIn && app.hasSpotifyTracks && hasTracks && !app.isLoadingPlaylist;

  document.body.classList.toggle("is-signed-in", loggedIn);
  document.body.classList.toggle("is-loading", app.isLoadingPlaylist);
  document.body.classList.toggle("is-ready", ready);

  ui.loginState.textContent = loggedIn ? "Signed in" : "Signed out";

  ui.selectedCount.textContent = hasTracks
    ? `${app.selectedIndex + 1} / ${app.tracks.length}`
    : "0 / 0";
  ui.trackTitle.textContent = track?.name || "No track selected";
  ui.trackArtist.textContent = track?.artists?.join(", ") || "-";
  ui.trackAlbum.textContent = track?.albumName || "-";
  ui.playlistName.textContent = app.playlistName || "Playlist";
  ui.playLabel.textContent = app.isPlaying ? "Pause" : "Play";
  ui.playButton.classList.toggle("is-playing", app.isPlaying);
  ui.playButton.setAttribute(
    "aria-label",
    app.isPlaying ? "Pause Spotify playback" : "Play selected track",
  );
  ui.loginButton.textContent = loggedIn ? "Loading" : "Log in with Spotify";

  ui.loginButton.disabled = loggedIn || !configured || app.isLoadingPlaylist;
  ui.logoutButton.disabled = !loggedIn;
  ui.refreshButton.disabled = !loggedIn || !configured || app.isLoadingPlaylist;
  ui.playButton.disabled = !loggedIn || !hasSpotifyTrack || app.isLoadingPlaylist;
  ui.pauseButton.disabled = !loggedIn || app.isLoadingPlaylist;
  ui.openButton.disabled = !track?.externalUrl;
  ui.prevButton.disabled = !hasTracks;
  ui.nextButton.disabled = !hasTracks;
}

function formatError(error) {
  if (!error) {
    return "Unknown error";
  }

  return error.message || String(error);
}

function formatPlaylistFetchError(error) {
  if (error?.status === 403) {
    return [
      "Spotify returned 403 Forbidden.",
      "For playlist item access, the logged-in Spotify account must own the playlist or be a collaborator.",
      "A public playlist that you can view in Spotify can still return 403 here.",
      "Create your own playlist or duplicate the tracks into one you own, then use that playlist ID.",
      "Open DevTools Console for the full Spotify error body.",
    ].join(" ");
  }

  return formatError(error);
}

function formatNoPlayableTracksMessage(result) {
  const diagnostics = result.diagnostics;

  if (!result.total) {
    return "Spotify says this playlist has 0 items. Add tracks to it, then refresh.";
  }

  if (!diagnostics.totalItemsSeen) {
    return `Spotify says the playlist has ${result.total} item(s), but returned no items on the first page.`;
  }

  const skippedParts = [
    diagnostics.skippedLocal ? `${diagnostics.skippedLocal} local file(s)` : "",
    diagnostics.skippedEpisode ? `${diagnostics.skippedEpisode} episode(s)` : "",
    diagnostics.skippedNullTrack ? `${diagnostics.skippedNullTrack} unavailable item(s)` : "",
    diagnostics.skippedNonTrack ? `${diagnostics.skippedNonTrack} non-track item(s)` : "",
    diagnostics.skippedMissingUri ? `${diagnostics.skippedMissingUri} item(s) without URI` : "",
    diagnostics.skippedOther ? `${diagnostics.skippedOther} unsupported item(s)` : "",
  ].filter(Boolean);

  const skippedText = skippedParts.length ? ` Skipped: ${skippedParts.join(", ")}.` : "";
  const sample = diagnostics.sampleSkipped
    ? ` First skipped item: ${diagnostics.sampleSkipped.name} (${diagnostics.sampleSkipped.reason}, ${diagnostics.sampleSkipped.uri}).`
    : "";

  return `Spotify returned ${diagnostics.totalItemsSeen} item(s), but none were normal Spotify tracks.${skippedText}${sample}`;
}

// ============================================================
// 9. Animation Loop
// ============================================================

function animate() {
  requestAnimationFrame(animate);

  const delta = Math.min(clock.getDelta(), 0.05);
  const rotationAlpha = 1 - Math.exp(-ROTATION_DAMPING * delta);
  const tileAlpha = 1 - Math.exp(-TILE_DAMPING * delta);

  // The group rotation eases toward targetRotation. Dragging and buttons only
  // change the target; the render loop supplies the smooth motion.
  app.currentRotation = lerp(app.currentRotation, app.targetRotation, rotationAlpha);
  carouselGroup.rotation.y = app.currentRotation;

  updateTileTransforms(tileAlpha);
  renderer.render(scene, camera);
}

function updateTileTransforms(alpha) {
  for (const tile of app.tiles) {
    const index = tile.userData.index;
    const isSelected = index === app.selectedIndex;
    const targetY = isSelected ? SELECTED_RISE : 0;
    const targetScale = isSelected ? SELECTED_SCALE : 1;
    const targetOffset = isSelected ? SELECTED_OUTWARD_OFFSET : 0;

    tile.userData.currentY = lerp(tile.userData.currentY, targetY, alpha);
    tile.userData.currentScale = lerp(tile.userData.currentScale, targetScale, alpha);
    tile.userData.currentOffset = lerp(tile.userData.currentOffset, targetOffset, alpha);

    const radius = app.radius + tile.userData.currentOffset;
    const angle = tile.userData.baseAngle;
    tile.position.set(
      Math.sin(angle) * radius,
      tile.userData.currentY,
      Math.cos(angle) * radius,
    );
    tile.scale.setScalar(tile.userData.currentScale);

    const mesh = tile.children[0];
    if (mesh?.material) {
      mesh.material.emissiveIntensity = isSelected ? 0.16 : 0;
    }
  }
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function mod(value, divisor) {
  return ((value % divisor) + divisor) % divisor;
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

async function boot() {
  initThree();
  bindUiEvents();
  bindInteractionEvents();
  createCarousel(makeDemoTracks(), { hasSpotifyTracks: false });
  animate();

  if (!isSpotifyConfigured()) {
    setPlaylistStatus("Set the Spotify config values in main.js first.", "warn");
    updateUi();
    return;
  }

  const handledCallback = await handleSpotifyRedirectCallback();
  updateUi();

  if (hasStoredLogin()) {
    await setupOptionalWebPlaybackSdk();
    await loadPlaylistFromSpotify();
  } else if (!handledCallback) {
    setPlaylistStatus("Log in with Spotify to load the configured playlist.", "warn");
  }

  updateUi();
}

boot();
