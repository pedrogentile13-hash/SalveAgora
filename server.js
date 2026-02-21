const express = require('express');
const cors = require('cors');
const { execFile, spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const YT_DLP = '/usr/local/bin/yt-dlp';
const DOWNLOAD_DIR = path.join(os.tmpdir(), 'salveagora');

if (!fs.existsSync(DOWNLOAD_DIR)) {
  fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });
}

function cleanUrl(url) {
  try {
    const parsed = new URL(url);
    // Remove tracking params from Instagram
    if (parsed.hostname.includes('instagram.com')) {
      return parsed.origin + parsed.pathname;
    }
    // For YouTube, keep only essential params
    if (parsed.hostname.includes('youtube.com')) {
      const v = parsed.searchParams.get('v');
      if (v) return `https://www.youtube.com/watch?v=${v}`;
    }
    return url;
  } catch {
    return url;
  }
}

function isValidUrl(url) {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    return (
      host.includes('instagram.com') ||
      host.includes('youtube.com') ||
      host.includes('youtu.be')
    );
  } catch {
    return false;
  }
}

// GET /api/info?url=...
// Returns available formats for the given URL
app.get('/api/info', (req, res) => {
  const { url } = req.query;

  if (!url || !isValidUrl(url)) {
    return res.status(400).json({ error: 'URL inválida. Use links do Instagram ou YouTube.' });
  }

  const cleanedUrl = cleanUrl(url);

  const args = [
    '--dump-json',
    '--no-playlist',
    '--no-warnings',
    '--cookies-from-browser', 'chrome',
    cleanedUrl,
  ];

  // Try without cookies first, then with cookies if needed
  const argsNoCookies = [
    '--dump-json',
    '--no-playlist',
    '--no-warnings',
    cleanedUrl,
  ];

  execFile(YT_DLP, argsNoCookies, { timeout: 30000 }, (err, stdout, stderr) => {
    if (err) {
      console.error('yt-dlp error:', stderr || err.message);
      return res.status(400).json({
        error: 'Não foi possível obter informações do vídeo. Verifique a URL e tente novamente.',
        detail: stderr || err.message,
      });
    }

    try {
      const info = JSON.parse(stdout);

      const formats = [];
      const seenResolutions = new Set();

      // MP4 video formats (deduplicated by resolution)
      if (info.formats) {
        const videoFormats = info.formats
          .filter(f => f.vcodec && f.vcodec !== 'none' && f.acodec && f.acodec !== 'none' && f.ext === 'mp4')
          .sort((a, b) => (b.height || 0) - (a.height || 0));

        for (const f of videoFormats) {
          const label = f.height ? `${f.height}p` : 'SD';
          if (!seenResolutions.has(label)) {
            seenResolutions.add(label);
            formats.push({
              id: f.format_id,
              label,
              type: 'mp4',
              height: f.height || 0,
              filesize: f.filesize || f.filesize_approx || null,
              ext: 'mp4',
            });
          }
        }

        // Also consider best video+audio via merge if no combined found
        if (formats.length === 0) {
          const videoOnly = info.formats
            .filter(f => f.vcodec && f.vcodec !== 'none' && (f.height || 0) > 0)
            .sort((a, b) => (b.height || 0) - (a.height || 0));

          const resGroups = {};
          for (const f of videoOnly) {
            const label = f.height ? `${f.height}p` : 'SD';
            if (!resGroups[label]) resGroups[label] = f;
          }

          for (const [label, f] of Object.entries(resGroups)) {
            formats.push({
              id: `bestvideo[height=${f.height}]+bestaudio/best[height=${f.height}]`,
              label,
              type: 'mp4',
              height: f.height || 0,
              filesize: null,
              ext: 'mp4',
            });
          }
        }
      }

      // Add MP3 option (audio only)
      formats.push({
        id: 'bestaudio',
        label: 'Melhor qualidade',
        type: 'mp3',
        height: 0,
        filesize: null,
        ext: 'mp3',
      });

      // Sort MP4 by resolution descending
      formats.sort((a, b) => {
        if (a.type === 'mp3' && b.type !== 'mp3') return 1;
        if (a.type !== 'mp3' && b.type === 'mp3') return -1;
        return b.height - a.height;
      });

      res.json({
        title: info.title || 'Vídeo',
        thumbnail: info.thumbnail || null,
        duration: info.duration || null,
        uploader: info.uploader || info.channel || null,
        formats,
      });
    } catch (parseErr) {
      console.error('JSON parse error:', parseErr);
      res.status(500).json({ error: 'Erro ao processar informações do vídeo.' });
    }
  });
});

// POST /api/download
// Streams the file download to the client
app.post('/api/download', (req, res) => {
  const { url, formatId, type } = req.body;

  if (!url || !isValidUrl(url)) {
    return res.status(400).json({ error: 'URL inválida.' });
  }
  if (!formatId || !type) {
    return res.status(400).json({ error: 'Formato não especificado.' });
  }

  const cleanedUrl = cleanUrl(url);
  const timestamp = Date.now();
  const outputTemplate = path.join(DOWNLOAD_DIR, `${timestamp}_%(title).100s.%(ext)s`);

  let args;

  if (type === 'mp3') {
    args = [
      '--no-playlist',
      '--no-warnings',
      '-f', 'bestaudio',
      '-x',
      '--audio-format', 'mp3',
      '--audio-quality', '0',
      '-o', outputTemplate,
      cleanedUrl,
    ];
  } else {
    // MP4
    const formatSpec = formatId.includes('+') || formatId.startsWith('best')
      ? formatId
      : `${formatId}+bestaudio/best[ext=mp4]/${formatId}`;

    args = [
      '--no-playlist',
      '--no-warnings',
      '-f', formatSpec,
      '--merge-output-format', 'mp4',
      '-o', outputTemplate,
      cleanedUrl,
    ];
  }

  console.log('Downloading:', cleanedUrl, 'args:', args.join(' '));

  const proc = spawn(YT_DLP, args);

  let stderr = '';
  proc.stderr.on('data', d => { stderr += d.toString(); });

  proc.on('close', code => {
    if (code !== 0) {
      console.error('Download failed:', stderr);
      return res.status(400).json({ error: 'Falha no download. Verifique a URL.', detail: stderr });
    }

    // Find the downloaded file
    const files = fs.readdirSync(DOWNLOAD_DIR)
      .filter(f => f.startsWith(`${timestamp}_`))
      .map(f => path.join(DOWNLOAD_DIR, f));

    if (files.length === 0) {
      return res.status(500).json({ error: 'Arquivo não encontrado após download.' });
    }

    const filePath = files[0];
    const fileName = path.basename(filePath);
    const ext = path.extname(filePath);
    const mimeType = ext === '.mp3' ? 'audio/mpeg' : 'video/mp4';

    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(fileName)}"`);
    res.setHeader('Content-Type', mimeType);
    res.setHeader('Content-Length', fs.statSync(filePath).size);

    const stream = fs.createReadStream(filePath);
    stream.pipe(res);

    stream.on('close', () => {
      fs.unlink(filePath, () => {});
    });

    res.on('error', () => {
      fs.unlink(filePath, () => {});
    });
  });

  proc.on('error', err => {
    console.error('Spawn error:', err);
    res.status(500).json({ error: 'Erro interno ao iniciar download.' });
  });
});

// Cleanup old temp files every hour
setInterval(() => {
  const files = fs.readdirSync(DOWNLOAD_DIR);
  const now = Date.now();
  files.forEach(f => {
    const fp = path.join(DOWNLOAD_DIR, f);
    try {
      const stat = fs.statSync(fp);
      if (now - stat.mtimeMs > 3600000) fs.unlinkSync(fp);
    } catch {}
  });
}, 3600000);

app.listen(PORT, () => {
  console.log(`SalveAgora rodando em http://localhost:${PORT}`);
});
