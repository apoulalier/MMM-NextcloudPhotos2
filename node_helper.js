const NodeHelper = require("node_helper");
const axios = require("axios");
const fs = require("fs");
const path = require("path");
const xml2js = require("xml2js");
const piexif = require("piexifjs");
const https = require("https");

let sharp;
try {
  sharp = require("sharp");
  // Limit sharp concurrency to 1 on low-memory devices (RP3)
  sharp.concurrency(1);
  // Limit sharp cache to reduce memory footprint
  sharp.cache({ memory: 50, files: 5, items: 20 });
} catch (err) {
  console.warn("[MMM-NextcloudPhotos2] sharp n'est pas disponible, les images seront sauvegardées sans redimensionnement.");
  sharp = null;
}

const AXIOS_TIMEOUT = 60000;
const MAX_RETRY_COUNT = 1;
const MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024; // source "database" : taille maximale d'une photo téléchargée

module.exports = NodeHelper.create({
  config: null,
  tokens: null,
  photoList: [],
  syncTimer: null,
  retryCount: 0,

  start: function () {
    console.log("[MMM-NextcloudPhotos2] Node helper started.");
  },

  socketNotificationReceived: function (notification, payload) {
    if (notification === "SET_CONFIG") {
      this.config = payload;
      this.cacheDir = path.join(__dirname, "cache");

      // Validate tokenFile path stays within module directory
      const tokenFileName = path.basename(this.config.tokenFile || "tokens.json");
      this.tokenFile = path.join(__dirname, tokenFileName);

      if (!fs.existsSync(this.cacheDir)) {
        fs.mkdirSync(this.cacheDir, { recursive: true });
      }

      // Source "nextcloud" : fonctionnement historique (OAuth2 + WebDAV, tokens.json).
      // Source "database" (par défaut) : photos ajoutées dans le back-office, lues avec l'identifiant
      // et le jeton du dispositif (voir plus bas).
      if (this.usesNextcloud()) this.loadTokens();
      this.startSync();
    }
  },

  // ─── Token Management ─────────────────────────────────────────

  loadTokens: function () {
    try {
      const data = fs.readFileSync(this.tokenFile, "utf8");
      this.tokens = JSON.parse(data);
      console.log("[MMM-NextcloudPhotos2] Token load.");
    } catch (err) {
      console.error("[MMM-NextcloudPhotos2] Impossible de charger les tokens :", err.message);
      console.error("[MMM-NextcloudPhotos2] Exécute le script setup_oauth.js !");
      this.sendSocketNotification("AUTH_ERROR", "Tokens introuvables. Exécute : node setup_oauth.js");
    }
  },

  saveTokens: function () {
    try {
      fs.writeFileSync(this.tokenFile, JSON.stringify(this.tokens, null, 2), "utf8");
    } catch (err) {
      console.error("[MMM-NextcloudPhotos2] Erreur lors de la sauvegarde du token :", err.message);
    }
  },

  isTokenExpired: function () {
    if (!this.tokens || !this.tokens.expires_at) return true;
    return Date.now() > this.tokens.expires_at - 60000;
  },

  refreshAccessToken: async function () {
    if (!this.tokens || !this.tokens.refresh_token) {
      throw new Error("Pas de refresh token. Relance le script setup_oauth.js !");
    }

    const ncUrl = (this.tokens.nextcloud_url || this.config.nextcloudUrl).replace(/\/+$/, "");
    const tokenUrl = `${ncUrl}/index.php/apps/oauth2/api/v1/token`;
    const params = new URLSearchParams();
    params.append("grant_type", "refresh_token");
    params.append("refresh_token", this.tokens.refresh_token);
    params.append("client_id", this.tokens.client_id);
    params.append("client_secret", this.tokens.client_secret);

    const response = await axios.post(tokenUrl, params.toString(), {
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      timeout: AXIOS_TIMEOUT,
    });

    this.tokens.access_token = response.data.access_token;
    this.tokens.refresh_token = response.data.refresh_token || this.tokens.refresh_token;
    this.tokens.expires_in = response.data.expires_in || 3600;
    this.tokens.expires_at = Date.now() + (response.data.expires_in || 3600) * 1000;

    this.saveTokens();
    console.log("[MMM-NextcloudPhotos2] Access token refresh OK.");
  },

  getValidToken: async function () {
    if (this.isTokenExpired()) {
      await this.refreshAccessToken();
    }
    return this.tokens.access_token;
  },

  // ─── Filename Sanitization ────────────────────────────────────

  sanitizeFilename: function (name) {
    // Strip path separators and traversal sequences
    let safe = path.basename(name);
    safe = safe.replace(/\.\./g, "_");
    safe = safe.replace(/[<>:"\/\\|?*\x00-\x1f]/g, "_");
    if (!safe || safe === "." || safe === "..") {
      safe = "unnamed_" + Date.now();
    }
    return safe;
  },

  // ─── Nextcloud API - File Listing ─────────────────────────────
  listPhotosInFolder: async function (folderPath = null, isSubfolder = false) {
    const token = await this.getValidToken();
    const baseFolderPath = folderPath || this.config.folder || "mirror";
    const username = this.config.username || (this.tokens && this.tokens.username);
    const baseUrl = (this.config.nextcloudUrl || this.tokens.nextcloud_url).replace(/\/+$/, "");

    if (!isSubfolder) davUrl = `${baseUrl}/remote.php/dav/files/${encodeURIComponent(username)}/${encodeURIComponent(baseFolderPath)}/`;
    else davUrl = `${baseUrl}/remote.php/dav/files/${encodeURIComponent(username)}/${this.config.folder}/${encodeURIComponent(baseFolderPath)}/`;

    const propfindBody = `<?xml version="1.0" encoding="UTF-8"?>
  <d:propfind xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns" xmlns:nc="http://nextcloud.org/ns">
    <d:prop>
      <d:displayname/>
      <d:getcontenttype/>
      <d:getcontentlength/>
      <d:getlastmodified/>
      <oc:fileid/>
      <d:resourcetype/>
    </d:prop>
  </d:propfind>`;

    const response = await axios({
      method: "PROPFIND",
      url: davUrl,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/xml",
        Depth: "1",
      },
      data: propfindBody,
      timeout: AXIOS_TIMEOUT,
    });

    const parsed = await xml2js.parseStringPromise(response.data, {
      explicitArray: false,
      tagNameProcessors: [xml2js.processors.stripPrefix],
    });

    const responses = parsed.multistatus.response;
    const items = Array.isArray(responses) ? responses : [responses];

    const imageExtensions = /\.(jpg|jpeg|png|webp|gif|bmp|tiff)$/i;
    const photos = [];

    for (const item of items) {
      const href = item.href;
      const props = item.propstat?.prop || item.propstat?.[0]?.prop;
      if (!props) continue;

      const contentType = props.getcontenttype || "";
      const rawName = props.displayname || path.basename(decodeURIComponent(href));
      const safeName = this.sanitizeFilename(rawName);

      // Si c'est un dossier et qu'on est dans le dossier racine (pas un sous-dossier)
      // Vérifie si le dossier est dans la liste des albums autorisés
      if (!isSubfolder && props.resourcetype && Object.keys(props.resourcetype).includes("collection") && this.config.albums && this.config.albums.includes(rawName)) {
        const subFolderPhotos = await this.listPhotosInFolder(rawName, true);
        photos.push(...subFolderPhotos);
      }
      // Si c'est une image, on l'ajoute à la liste
      else if (contentType.startsWith("image/") || imageExtensions.test(safeName)) {
        photos.push({
          name: safeName,
          href: href,
          contentType: contentType,
          size: parseInt(props.getcontentlength, 10) || 0,
          lastModified: props.getlastmodified || "",
          folderName: baseFolderPath,
        });
      }
    }

    if (!isSubfolder) console.info(`[MMM-NextcloudPhotos2] ${photos.length} photos trouvées dans /${baseFolderPath}/.`);
    return photos;
  },

  /**
   * Convertit des coordonnées GPS en ville et pays via une API de géocodage.
   * @param {number} latitude - Latitude
   * @param {number} longitude - Longitude
   * @returns {Promise<{city: string, country: string}|null>} - Ville et pays, ou null en cas d'erreur
   */
  geocodeCoordinates: async function (latitude, longitude) {
    try {
      // Utilise Nominatim (OpenStreetMap) pour le géocodage inverse
      const geoApiUrl = `https://nominatim.openstreetmap.org/reverse?format=json&lat=${latitude}&lon=${longitude}`;
      const geoResponse = await axios.get(geoApiUrl, {
        timeout: AXIOS_TIMEOUT,
        headers: {
          'User-Agent': 'MMM-NextcloudPhotos/1.0' // Obligatoire pour Nominatim
        }
      });

      // Extrait la ville et le pays
      const address = geoResponse.data.address;
      const city = address.city || address.town || address.village || address.hamlet;
      const country = address.country;
      return city + " | " + country;
    } catch (e) {
      console.warn(`[MMM-NextcloudPhotos2] Impossible de géocoder les coordonnées (${latitude}, ${longitude}): ${e.message}`);
      return null;
    }
  },

  /**
 * Extrait les métadonnées EXIF d'un buffer ou d'un fichier.
 */
  extractExifData: async function (arrayBuffer) {
    try {
      const buffer = Buffer.from(arrayBuffer);
      const binaryString = buffer.toString("binary");
      const exifData = piexif.load(binaryString);

      if (!exifData) {
        console.error("Aucune donnée EXIF trouvée dans l'image");
      }

      const gps = exifData.GPS || {};
      const exif = exifData.Exif || {};
      const th = exifData["0th"] || {};

      const latDMS = gps[piexif.GPSIFD.GPSLatitude];
      const latRef = gps[piexif.GPSIFD.GPSLatitudeRef];
      const lonDMS = gps[piexif.GPSIFD.GPSLongitude];
      const lonRef = gps[piexif.GPSIFD.GPSLongitudeRef];

      let latitude = this._convertDmsToDecimal(latDMS);
      let longitude = this._convertDmsToDecimal(lonDMS);

      if (latitude !== null && latRef === "S") latitude = -latitude;
      if (longitude !== null && lonRef === "W") longitude = -longitude;

      return {
        dateTaken: exif[piexif.ExifIFD.DateTimeOriginal] ? this._fromExifDate(exif[piexif.ExifIFD.DateTimeOriginal]) : null,
        latitude: latitude || null,
        longitude: longitude || null,
        folderName: exif[piexif.ExifIFD.UserComment] || null,
        location: th[piexif.ImageIFD.ImageDescription] ? th[piexif.ImageIFD.ImageDescription]: null,
      };
    } catch (e) {
      console.warn("[WARNING] Impossible de lire les EXIF:", e.message);
      return { dateTaken: null, latitude: null, longitude: null, folderName: null, location: null };
    }
  },

  /**
   * Insère des métadonnées EXIF dans un buffer d'image.
   * @param {Buffer} imageBuffer - Buffer de l'image source.
   * @param {Object} exifData - Objet contenant les EXIF à insérer (dateTaken, latitude, longitude, folderName, location, etc.).
   * @returns {Buffer} - Nouveau buffer avec les EXIF mis à jour.
   */
  insertExifData: async function (imageBuffer, exifData) {
    // 1. Convertir en binary string (format attendu par piexifjs)
    const inputBuffer = Buffer.from(imageBuffer);
    const binaryString = inputBuffer.toString("binary");

    const exifObj = {
      "0th":   {},
      "Exif": {},
    };

    if (exifData.folderName) exifObj["Exif"][piexif.ExifIFD.UserComment] = exifData.folderName;
    if (exifData.dateTaken) exifObj["Exif"][piexif.ExifIFD.DateTimeOriginal] = this._toExifDate(exifData.dateTaken);

    if (exifData.latitude != null && exifData.longitude != null) {
      exifObj["GPS"] = {}; // Créer la clé GPS uniquement si nécessaire
      exifObj["GPS"][piexif.GPSIFD.GPSLatitude] = this._convertDecimalToDms(exifData.latitude);
      exifObj["GPS"][piexif.GPSIFD.GPSLongitude] = this._convertDecimalToDms(exifData.longitude);
      exifObj["GPS"][piexif.GPSIFD.GPSLatitudeRef] = exifData.latitude >= 0 ? "N" : "S";
      exifObj["GPS"][piexif.GPSIFD.GPSLongitudeRef] = exifData.longitude >= 0 ? "E" : "W";
      // Si le géocodage échoue (hors ligne, limite de Nominatim), on garde quand même la date et les coordonnées :
      // piexif.dump échoue sur une valeur nulle et l'image perdait alors tous ses EXIF.
      const place = await this.geocodeCoordinates(exifData.latitude, exifData.longitude);
      if (place) exifObj["0th"][piexif.ImageIFD.ImageDescription] = place;
    }

    try {
      const exifBytes = piexif.dump(exifObj);
      // 5. Injecter dans l'image et retourner un Buffer Node.js
      const updatedBinary = piexif.insert(exifBytes, binaryString);
      return Buffer.from(updatedBinary, "binary");
    } catch (exifError) {
      console.error("[ERROR] Échec de l'insertion EXIF (piexif) :", exifError.message);
      return imageBuffer; // Retourne le buffer original en cas d'échec
    }
  },

  // Helper pour convertir les coordonnées décimales en DMS (degrés, minutes, secondes)
  _convertDecimalToDms: function (decimal) {
    const abs = Math.abs(decimal);
    const deg = Math.floor(abs);
    const minFloat = (abs - deg) * 60;
    const min = Math.floor(minFloat);
    const sec = (minFloat - min) * 60;
    return [
      [deg, 1],
      [min, 1],
      [Math.round(sec * 100), 100],
    ];
  },

  _convertDmsToDecimal: function (dms) {
    if (!Array.isArray(dms) || dms.length < 3) return null;
    const deg = dms[0][0] / dms[0][1];
    const min = dms[1][0] / dms[1][1];
    const sec = dms[2][0] / dms[2][1];
    return deg + min / 60 + sec / 3600;
  },

  // Stockage → EXIF  ("2024-07-21T11:02:26" → "2024:07:21 11:02:26")
_toExifDate: function (isoStr) {
  const [datePart, timePart] = isoStr.split("T");
  return `${datePart.replace(/-/g, ":")} ${timePart.replace(/-/g, ":")}`;
},

// EXIF → Stockage  ("2024:07:21 11:02:26" → "2024-07-21T11:02:26")
_fromExifDate: function(exifStr) {
  const [datePart, timePart] = exifStr.split(" ");
  return `${datePart.replace(/:/g, "-")}T${timePart}`;
},

  downloadPhoto: async function (photo) {
    const token = await this.getValidToken();
    const baseUrl = (this.config.nextcloudUrl || this.tokens.nextcloud_url).replace(/\/+$/, "");

    // SSRF protection
    const downloadUrl = `${baseUrl}${photo.href}`;
    const parsedDownload = new URL(downloadUrl);
    const parsedBase = new URL(baseUrl);
    if (parsedDownload.host !== parsedBase.host) {
      throw new Error(`URL host mismatch: ${parsedDownload.host} !== ${parsedBase.host}`);
    }

    // Chemin local
    const baseName = path.parse(photo.name).name;
    const localName = sharp ? baseName + ".jpg" : photo.name;
    const localPath = path.join(this.cacheDir, localName);

    // Vérification du chemin
    const resolvedPath = path.resolve(localPath);
    const resolvedCache = path.resolve(this.cacheDir);
    if (!resolvedPath.startsWith(resolvedCache + path.sep) && resolvedPath !== resolvedCache) {
      throw new Error(`Invalid filename, path traversal attempt: ${localName}`);
    }

    // Variables pour les métadonnées
    let exifData = { dateTaken: null, latitude: null, longitude: null, location: null, folderName: null };
    let imageBuffer = null;

    // --- 1. Téléchargement (si nécessaire => si non présent dans le dossier cache local) ---
    if (!fs.existsSync(localPath)) {
      const response = await axios.get(downloadUrl, {
        headers: { Authorization: `Bearer ${token}` },
        responseType: "arraybuffer",
        timeout: AXIOS_TIMEOUT,
        maxRedirects: 0,
      });
      imageBuffer = response.data;

      // 1. Extraction des EXIF (distant)
      exifData = await this.extractExifData(imageBuffer);
      exifData.folderName = photo.folderName;

      // --- 2. Redimensionnement (si nécessaire) ---
      if (sharp) {
        const image = sharp(imageBuffer, {
          limitInputPixels: 80000000,
        }); // Force la conversion en JPEG

        // Traitement Sharp (redimensionnement, rotation, etc.)
        let processedBuffer = await image
          .rotate()
          .resize(this.config.maxWidth || 1920, this.config.maxHeight || 1080, {
            fit: "inside",
            withoutEnlargement: true,
          })
          .jpeg({
            quality: this.config.imageQuality || 80,
            progressive: true,
          })
          .toBuffer(); // Récupère le buffer trait

        // 4. Insertion des EXIF distant sur le buffer local
        processedBuffer = await this.insertExifData(processedBuffer, exifData);
        imageBuffer = processedBuffer;
        // Réécrit le fichier avec les EXIF
        fs.writeFileSync(localPath, processedBuffer);
        
        image.destroy();
        console.log(`[DEBUG] Image sauvegardée (redimensionnée + EXIF préservés): ${localPath}`);
        
      } else {
        fs.writeFileSync(localPath, imageBuffer);
        console.log(`[DEBUG] Image sauvegardée (brute): ${localPath}`);
      }
    }
    else { // si fichier présent en local
      // Lit le fichier local si déjà en cache
      imageBuffer = fs.readFileSync(localPath);
    }

    // 1. Extraction des EXIF (local)
    exifData = await this.extractExifData(imageBuffer);

    // --- 4. Retour des données ---
    return {
      localPath,
      localName,
      exifData,
    };
  },
  // ─── Source "database" : photos ajoutées dans le back-office ──
  // Le dispositif s'authentifie auprès du serveur (POST /auth) avec son identifiant et son jeton, puis lit
  // GET /api/photos/:id (liste) et GET /api/photos/:id/:photoId/file (image). Même traitement que pour
  // Nextcloud ensuite : redimensionnement (sharp), EXIF conservés, cache local.
  // Le jeton (PI_TOKEN) n'est lu que dans l'environnement : MagicMirror sert la config des modules au
  // navigateur, un secret n'a pas sa place dans la config du module.

  usesNextcloud: function () {
    return !!this.config && this.config.source === "nextcloud";
  },

  // Jeton du dispositif : variable d'environnement PI_TOKEN, sinon fichier device.token (écrit par getconfigmm.sh
  // dans le dossier config de MagicMirror, lisible par son seul propriétaire). L'environnement de getconfigmm.sh
  // n'est pas forcément celui du service MagicMirror, d'où ce second chemin. Option deviceTokenFile : autre chemin.
  readDeviceToken: function () {
    if (process.env.PI_TOKEN) return process.env.PI_TOKEN;
    const file = this.config.deviceTokenFile
      ? path.resolve(String(this.config.deviceTokenFile))
      : path.join(__dirname, "..", "..", "config", "device.token");
    try {
      return fs.readFileSync(file, "utf8").trim();
    } catch (e) {
      return "";
    }
  },

  databaseSettings: function () {
    if (this.config.source && this.config.source !== "database") {
      throw new Error(`source "${this.config.source}" inconnue (attendu : "database" ou "nextcloud")`);
    }
    const apiUrl = String(this.config.apiUrl || process.env.API_URL || "").trim().replace(/\/+$/, "");
    const deviceId = String(this.config.deviceId || process.env.PI_ID || "").trim();
    const deviceToken = this.readDeviceToken();
    if (!/^https?:\/\/[^/\s]+/i.test(apiUrl)) throw new Error("adresse du serveur absente (option apiUrl ou variable d'environnement API_URL)");
    if (!/^\d+$/.test(deviceId)) throw new Error("identifiant du dispositif absent (option deviceId ou variable d'environnement PI_ID)");
    if (!deviceToken) throw new Error("jeton du dispositif absent (variable d'environnement PI_TOKEN ou fichier device.token du dossier config de MagicMirror)");
    return { apiUrl, deviceId, deviceToken };
  },

  databaseAxiosOptions: function (extra = {}) {
    const options = { timeout: AXIOS_TIMEOUT, maxRedirects: 0, ...extra };
    // insecureTls : serveur sans certificat valide (équivalent du "curl -k" de getconfigmm.sh)
    if (this.config.insecureTls) options.httpsAgent = new https.Agent({ rejectUnauthorized: false });
    return options;
  },

  loginDatabase: async function () {
    const { apiUrl, deviceId, deviceToken } = this.databaseSettings();
    const response = await axios.post(`${apiUrl}/auth`, { username: deviceId, password: deviceToken }, this.databaseAxiosOptions());
    const jwt = response.data && response.data.token;
    if (!jwt) throw new Error("réponse d'authentification sans jeton");
    // Le jeton de dispositif est court (15 min) : on lit son expiration pour le renouveler avant
    let expiresAt = Date.now() + 10 * 60 * 1000;
    try {
      const exp = JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString("utf8")).exp;
      if (exp) expiresAt = exp * 1000;
    } catch (e) { /* durée par défaut */ }
    this.dbToken = { jwt, expiresAt };
    console.log("[MMM-NextcloudPhotos2] Connecté au serveur.");
  },

  getDatabaseToken: async function (force) {
    if (force || !this.dbToken || Date.now() > this.dbToken.expiresAt - 60000) await this.loginDatabase();
    return this.dbToken.jwt;
  },

  databaseGet: async function (urlPath, extra = {}) {
    const { apiUrl } = this.databaseSettings();
    const jwt = await this.getDatabaseToken(false);
    return axios.get(`${apiUrl}${urlPath}`, this.databaseAxiosOptions({ headers: { Authorization: `Bearer ${jwt}` }, ...extra }));
  },

  // Nom du fichier en cache : l'identifiant de photo ne change jamais de contenu ni n'est réutilisé
  databaseCacheName: function (photo) {
    const ext = sharp ? "jpg" : ({ "image/png": "png", "image/webp": "webp" }[photo.mime] || "jpg");
    return `db-${photo.id}.${ext}`;
  },

  // Télécharge (si absente du cache), redimensionne et décrit une photo
  cacheDatabasePhoto: async function (photo, deviceId) {
    if (!Number.isInteger(photo.id) || photo.id < 1) throw new Error(`identifiant de photo invalide : ${photo.id}`);
    const localName = this.databaseCacheName(photo);
    const localPath = path.join(this.cacheDir, localName);

    if (!fs.existsSync(localPath)) {
      const response = await this.databaseGet(`/api/photos/${deviceId}/${photo.id}/file`, {
        responseType: "arraybuffer",
        maxContentLength: MAX_DOWNLOAD_BYTES,
      });
      let imageBuffer = Buffer.from(response.data);

      if (sharp) {
        const exifData = await this.extractExifData(imageBuffer); // EXIF de l'original : sharp ne les conserve pas
        const image = sharp(imageBuffer, { limitInputPixels: 80000000 });
        let processed = await image
          .rotate()
          .resize(this.config.maxWidth || 1920, this.config.maxHeight || 1080, { fit: "inside", withoutEnlargement: true })
          .jpeg({ quality: this.config.imageQuality || 80, progressive: true })
          .toBuffer();
        image.destroy();
        imageBuffer = await this.insertExifData(processed, exifData);
      }
      // Écriture atomique : un arrêt en cours d'écriture ne laisse pas un fichier tronqué pris pour valide
      fs.writeFileSync(localPath + ".part", imageBuffer);
      fs.renameSync(localPath + ".part", localPath);
      if (this.dbMeta) this.dbMeta.delete(localName);
    }

    // Métadonnées (date de prise de vue, lieu) : lues une seule fois par fichier
    if (!this.dbMeta) this.dbMeta = new Map();
    let meta = this.dbMeta.get(localName);
    if (!meta) {
      meta = await this.extractExifData(fs.readFileSync(localPath));
      this.dbMeta.set(localName, meta);
    }
    return {
      name: localName,
      path: localPath,
      url: `/modules/MMM-NextcloudPhotos2/cache/${encodeURIComponent(localName)}`,
      folderName: null, // pas de dossier : pas de titre d'album
      title: photo.name || null, // nom de la photo, modifiable dans le back-office : affiché à la place de l'album
      dateTaken: meta.dateTaken,
      location: meta.location,
    };
  },

  // Supprime du cache les fichiers qui ne sont plus à afficher (fichiers ordinaires seulement)
  cleanCache: function (keepNames) {
    for (const file of fs.readdirSync(this.cacheDir)) {
      if (keepNames.has(file)) continue;
      const filePath = path.join(this.cacheDir, file);
      const stat = fs.lstatSync(filePath);
      if (stat.isFile()) {
        fs.unlinkSync(filePath);
        if (this.dbMeta) this.dbMeta.delete(file);
        console.log(`[MMM-NextcloudPhotos2] Erase from cache: ${file}`);
      }
    }
  },

  doDatabaseSync: async function (isRetry) {
    let settings;
    try {
      settings = this.databaseSettings();
    } catch (err) {
      console.error(`[MMM-NextcloudPhotos2] Configuration incomplète : ${err.message}`);
      this.sendSocketNotification("AUTH_ERROR", `Configuration incomplète : ${err.message}`);
      return;
    }

    try {
      if (!isRetry) {
        console.log("[MMM-NextcloudPhotos2] Synchro (base de données) beginning...");
        this.retryCount = 0;
      }

      const response = await this.databaseGet(`/api/photos/${settings.deviceId}`);
      const remote = Array.isArray(response.data && response.data.photos) ? response.data.photos : [];

      const photos = [];
      for (const photo of remote) {
        try {
          photos.push(await this.cacheDatabasePhoto(photo, settings.deviceId));
        } catch (dlErr) {
          console.error(`[MMM-NextcloudPhotos2] Error (photo ${photo && photo.id}):`, dlErr.message);
        }
      }
      // Si le serveur a des photos mais qu'aucune n'a pu être récupérée (panne passagère) : on garde l'affichage actuel
      if (remote.length > 0 && photos.length === 0) throw new Error("aucune photo n'a pu être récupérée");

      // Nettoyage sur la liste du serveur (pas sur les seules réussites) : un échec ponctuel ne vide pas le cache
      this.cleanCache(new Set(remote.map((p) => this.databaseCacheName(p))));

      this.photoList = photos;
      this.sendSocketNotification("PHOTOS_UPDATED", this.photoList);
      console.log(`[MMM-NextcloudPhotos2] Update ending. ${photos.length} pictures available.`);
    } catch (err) {
      const status = err.response && err.response.status;
      console.error("[MMM-NextcloudPhotos2] Synchro error:", status ? `HTTP ${status}` : err.message);

      if (status === 401 && this.retryCount < MAX_RETRY_COUNT) {
        this.retryCount++;
        try {
          await this.getDatabaseToken(true);
          await this.doDatabaseSync(true);
        } catch (loginErr) {
          this.sendSocketNotification("AUTH_ERROR", "Connexion refusée par le serveur : vérifie PI_ID et PI_TOKEN.");
        }
      } else if (status === 401 || status === 403) {
        this.sendSocketNotification("AUTH_ERROR", "Accès refusé par le serveur : vérifie PI_ID et PI_TOKEN.");
      }
    }
  },

  // ─── Sync Logic ───────────────────────────────────────────────

  startSync: function () {
    this.runSync();

    const interval = this.config.syncInterval || 10 * 60 * 1000;
    if (this.syncTimer) clearInterval(this.syncTimer);
    this.syncTimer = setInterval(() => {
      this.runSync();
    }, interval);
  },

  // Une synchro selon la source choisie
  runSync: function () {
    return this.usesNextcloud() ? this.doSync() : this.doDatabaseSync();
  },

  doSync: async function (isRetry) {
    if (!this.tokens) {
      this.sendSocketNotification("AUTH_ERROR", "No token.");
      return;
    }

    try {
      if (!isRetry) {
        console.log("[MMM-NextcloudPhotos2] Synchro beginning...");
        this.retryCount = 0;
      }

      const remotePhotos = await this.listPhotosInFolder();

      const localPaths = [];
      for (const photo of remotePhotos) {
        try {
          const { localPath, localName, exifData } = await this.downloadPhoto(photo);
          localPaths.push({
            name: localName,
            path: localPath,
            url: `/modules/MMM-NextcloudPhotos2/cache/${encodeURIComponent(localName)}`,
            folderName: exifData?.folderName,
            dateTaken: exifData?.dateTaken, // Date de prise de vue
            location: exifData?.location,  // Ville et pays
          });
        } catch (dlErr) {
          console.error(`[MMM-NextcloudPhotos2] Error (${photo.name}):`, dlErr.message);
        }
      }

      // Clean up: remove cached files that no longer exist remotely
      const remoteNames = new Set(localPaths.map((p) => p.name));
      const cachedFiles = fs.readdirSync(this.cacheDir);
      for (const file of cachedFiles) {
        if (!remoteNames.has(file)) {
          const filePath = path.join(this.cacheDir, file);
          // Only delete regular files, skip symlinks
          const stat = fs.lstatSync(filePath);
          if (stat.isFile()) {
            fs.unlinkSync(filePath);
            console.log(`[MMM-NextcloudPhotos2] Erase from cache: ${file}`);
          }
        }
      }

      this.photoList = localPaths;
      this.sendSocketNotification("PHOTOS_UPDATED", this.photoList);
      console.log(`[MMM-NextcloudPhotos2] Update ending. ${localPaths.length} pictures available.`);
    } catch (err) {
      console.error("[MMM-NextcloudPhotos2] Synchro error:", err.message);

      if (err.response?.status === 401 && this.retryCount < MAX_RETRY_COUNT) {
        this.retryCount++;
        try {
          await this.refreshAccessToken();
          await this.doSync(true);
        } catch (refreshErr) {
          this.sendSocketNotification("AUTH_ERROR", "Echec du rafraîchissement du token. Relance : node setup_oauth.js");
        }
      }
    }
  },
});

