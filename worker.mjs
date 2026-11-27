import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import puppeteer from 'puppeteer';

const execFileAsync = promisify(execFile);

const APP_URL = String(process.env.APP_URL || '').trim().replace(/\/+$/, '');
const CRON_TOKEN = String(process.env.CRON_TOKEN || '').trim();

if (!APP_URL || !CRON_TOKEN) {
    console.error('Missing APP_URL or CRON_TOKEN environment variable.');
    process.exit(1);
}

function escHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

async function runCmd(bin, args, timeoutMs = 180000) {
    return execFileAsync(bin, args, { timeout: timeoutMs, maxBuffer: 20 * 1024 * 1024 });
}

async function probeDuration(filePath, fallback = 10.0) {
    try {
        const { stdout } = await runCmd('ffprobe', [
            '-v', 'error',
            '-show_entries', 'format=duration',
            '-of', 'default=noprint_wrappers=1:nokey=1',
            filePath,
        ], 20000);
        const val = parseFloat(String(stdout || '').trim());
        return val > 0.2 ? val : fallback;
    } catch {
        return fallback;
    }
}

async function hasAudioStream(filePath) {
    try {
        const { stdout } = await runCmd('ffprobe', [
            '-v', 'error',
            '-select_streams', 'a',
            '-show_entries', 'stream=index',
            '-of', 'csv=p=0',
            filePath,
        ], 20000);
        return String(stdout || '').trim() !== '';
    } catch {
        return false;
    }
}

async function downloadFile(url, destPath) {
    const headers = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        Accept: '*/*',
    };
    if (/pinterest|pinimg/i.test(url)) {
        headers.Referer = 'https://www.pinterest.com/';
    }
    const res = await fetch(url, { headers, redirect: 'follow' });
    if (!res.ok) {
        throw new Error(`HTTP ${res.status} downloading ${url}`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 512) {
        throw new Error(`Empty response downloading ${url}`);
    }
    fs.writeFileSync(destPath, buf);
    return destPath;
}

async function downloadAsDataUri(url) {
    try {
        const headers = {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        };
        if (/pinterest|pinimg/i.test(url)) {
            headers.Referer = 'https://www.pinterest.com/';
        }
        const res = await fetch(url, { headers, redirect: 'follow' });
        if (!res.ok) return null;
        const mime = res.headers.get('content-type') || 'image/jpeg';
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length < 256) return null;
        return `data:${mime.split(';')[0]};base64,${buf.toString('base64')}`;
    } catch {
        return null;
    }
}

async function buildAudioMixWav(tmpDir, audioTracks, targetDuration) {
    if (!Array.isArray(audioTracks) || audioTracks.length === 0) {
        return null;
    }
    const wavParts = [];
    for (let i = 0; i < audioTracks.length; i++) {
        const u = String(audioTracks[i]?.url || '').trim();
        if (!u) continue;
        const rawPath = path.join(tmpDir, `aud_raw_${i}`);
        const wavPath = path.join(tmpDir, `aud_norm_${i}.wav`);
        try {
            await downloadFile(u, rawPath);
            await runCmd('ffmpeg', [
                '-y', '-i', rawPath,
                '-vn', '-ar', '48000', '-ac', '2', '-c:a', 'pcm_s16le',
                wavPath,
            ], 45000);
            if (fs.existsSync(wavPath) && fs.statSync(wavPath).size > 1000) {
                wavParts.push(wavPath);
            }
        } catch (err) {
            console.warn(`Audio track skipped (${u}): ${err.message}`);
        }
    }
    if (wavParts.length === 0) return null;

    const mergedWav = path.join(tmpDir, 'aud_merged.wav');
    const durStr = targetDuration.toFixed(3);
    if (wavParts.length === 1) {
        await runCmd('ffmpeg', [
            '-y', '-i', wavParts[0],
            '-af', `apad=whole_dur=${durStr}`,
            '-t', durStr,
            '-ar', '48000', '-ac', '2', '-c:a', 'pcm_s16le',
            mergedWav,
        ], 45000);
        return mergedWav;
    }

    const listPath = path.join(tmpDir, 'aud_concat.txt');
    fs.writeFileSync(listPath, wavParts.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join('\n'));
    await runCmd('ffmpeg', [
        '-y', '-f', 'concat', '-safe', '0', '-i', listPath,
        '-af', `apad=whole_dur=${durStr}`,
        '-t', durStr,
        '-ar', '48000', '-ac', '2', '-c:a', 'pcm_s16le',
        mergedWav,
    ], 60000);
    return mergedWav;
}

function buildFontFaceCss() {
    return `
        @font-face {
            font-family: 'BotBangla';
            src: url('${APP_URL}/fonts/bangla/HindSiliguri-Bold.ttf') format('truetype');
            font-weight: 700;
        }
        @font-face {
            font-family: 'BotEnglish';
            src: url('${APP_URL}/fonts/english/Gabarito-Regular.ttf') format('truetype');
            font-weight: 400;
        }
    `;
}

async function screenshotHtmlCard(browser, html, outPngPath) {
    const page = await browser.newPage();
    try {
        await page.setViewport({ width: 1080, height: 1920, deviceScaleFactor: 1 });
        await page.setContent(html, { waitUntil: 'networkidle0', timeout: 30000 });
        await page.evaluate(() => document.fonts.ready);
        await page.screenshot({ path: outPngPath, type: 'png' });
    } finally {
        await page.close();
    }
}

function buildSlideHtml(imgDataUri, { tag = '', title = '', price = '', sub = '' } = {}) {
    const hasOverlay = Boolean(tag || title || price || sub);
    return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<style>
${buildFontFaceCss()}
* { box-sizing: border-box; margin: 0; padding: 0; }
body {
    width: 1080px;
    height: 1920px;
    overflow: hidden;
    background: #070b13;
    position: relative;
    font-family: 'BotEnglish', 'BotBangla', 'Noto Sans Bengali', sans-serif;
    color: #fff;
}
.bg {
    position: absolute;
    inset: -60px;
    background-image: url('${imgDataUri}');
    background-size: cover;
    background-position: center;
    filter: blur(42px) brightness(0.42);
}
.fg-wrap {
    position: absolute;
    left: 0;
    right: 0;
    top: ${hasOverlay ? '120px' : '80px'};
    bottom: ${hasOverlay ? '540px' : '80px'};
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 40px;
}
.fg {
    max-width: 100%;
    max-height: 100%;
    border-radius: 36px;
    box-shadow: 0 30px 90px rgba(0,0,0,0.75);
    border: 4px solid rgba(255,255,255,0.16);
    object-fit: contain;
}
.card {
    position: absolute;
    left: 56px;
    right: 56px;
    bottom: 96px;
    background: rgba(10, 15, 28, 0.88);
    border: 2px solid rgba(16, 185, 129, 0.45);
    border-radius: 34px;
    padding: 38px 42px;
    text-align: center;
    box-shadow: 0 24px 60px rgba(0,0,0,0.6);
}
.tag {
    display: inline-block;
    padding: 10px 26px;
    border-radius: 999px;
    background: rgba(6, 182, 212, 0.18);
    border: 2px solid rgba(6, 182, 212, 0.45);
    color: #67e8f9;
    font-size: 26px;
    font-weight: 700;
    letter-spacing: 1px;
    margin-bottom: 18px;
}
.title {
    font-size: 40px;
    font-weight: 700;
    line-height: 1.3;
    color: #ffffff;
    margin-bottom: 16px;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
}
.price {
    font-size: 54px;
    font-weight: 800;
    color: #34d399;
    margin-bottom: 10px;
}
.sub {
    font-size: 28px;
    color: #fcd34d;
    font-weight: 600;
}
</style>
</head>
<body>
<div class="bg"></div>
<div class="fg-wrap"><img class="fg" src="${imgDataUri}"></div>
${hasOverlay ? `
<div class="card">
    ${tag ? `<div class="tag">${escHtml(tag)}</div>` : ''}
    ${title ? `<div class="title">${escHtml(title)}</div>` : ''}
    ${price ? `<div class="price">${escHtml(price)}</div>` : ''}
    ${sub ? `<div class="sub">${escHtml(sub)}</div>` : ''}
</div>` : ''}
</body>
</html>`;
}

function buildOutroHtml(brand, logoDataUri) {
    return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<style>
${buildFontFaceCss()}
* { box-sizing: border-box; margin: 0; padding: 0; }
body {
    width: 1080px;
    height: 1920px;
    background: radial-gradient(circle at 20% 25%, rgba(16,185,129,0.22), transparent 50%),
                radial-gradient(circle at 80% 75%, rgba(6,182,212,0.2), transparent 50%),
                #070b13;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    text-align: center;
    padding: 80px;
    font-family: 'BotEnglish', 'BotBangla', 'Noto Sans Bengali', sans-serif;
    color: #fff;
}
.logo { width: 260px; height: 260px; object-fit: contain; margin-bottom: 48px; }
h1 { font-size: 66px; font-weight: 800; margin-bottom: 24px; }
.cta { font-size: 36px; font-weight: 700; color: #34d399; margin-bottom: 34px; }
.meta { font-size: 30px; color: #cbd5e1; margin-top: 12px; }
</style>
</head>
<body>
${logoDataUri ? `<img class="logo" src="${logoDataUri}">` : ''}
<h1>${escHtml(brand.brand_name || 'ShopBaseBD')}</h1>
<div class="cta">Order Now — Fast Home Delivery</div>
${brand.brand_whatsapp ? `<div class="meta">WhatsApp: ${escHtml(brand.brand_whatsapp)}</div>` : ''}
${brand.brand_fb_page ? `<div class="meta">${escHtml(brand.brand_fb_page)}</div>` : ''}
</body>
</html>`;
}

async function processProductReel(job, brand, browser, tmpDir) {
    const post = job.post;
    const rawImgs = Array.isArray(post.images) ? post.images.slice(0, 5) : [];
    const imgUris = [];
    for (const u of rawImgs) {
        const uri = await downloadAsDataUri(u);
        if (uri) imgUris.push(uri);
    }
    if (imgUris.length === 0) throw new Error('No product images available');

    const segFiles = [];
    let totalDur = 0;

    const vfHook = '[0:v]split=2[bg][fg];[bg]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,boxblur=25:5,eq=brightness=-0.16[bgb];[fg]scale=1040:1800:force_original_aspect_ratio=decrease[fgb];[bgb][fgb]overlay=(W-w)/2:(H-h)/2,fps=30,format=yuv420p[vout]';
    const usedHooks = [];
    if (Array.isArray(job.hooks) && job.hooks.length > 0) {
        const h = job.hooks[0];
        const rawHook = path.join(tmpDir, 'hook_raw.mp4');
        await downloadFile(h.url, rawHook);
        const hdur = Math.max(2.0, Math.min(15.0, await probeDuration(rawHook, 6.0)));
        const hookSeg = path.join(tmpDir, 'seg_hook.mp4');
        const hasAud = await hasAudioStream(rawHook);
        const args = hasAud
            ? [
                '-y', '-i', rawHook,
                '-filter_complex', `${vfHook};[0:a]volume=0.35,aresample=48000,aformat=channel_layouts=stereo[aout]`,
                '-map', '[vout]', '-map', '[aout]',
                '-t', hdur.toFixed(3),
                '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '24', '-pix_fmt', 'yuv420p', '-video_track_timescale', '30000',
                '-c:a', 'aac', '-b:a', '128k', hookSeg,
            ]
            : [
                '-y', '-i', rawHook,
                '-f', 'lavfi', '-t', hdur.toFixed(3), '-i', 'anullsrc=r=48000:cl=stereo',
                '-filter_complex', vfHook,
                '-map', '[vout]', '-map', '1:a',
                '-t', hdur.toFixed(3),
                '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '24', '-pix_fmt', 'yuv420p', '-video_track_timescale', '30000',
                '-c:a', 'aac', '-b:a', '128k', hookSeg,
            ];
        await runCmd('ffmpeg', args);
        segFiles.push(hookSeg);
        totalDur += hdur;
        usedHooks.push({
            hook_id: h.id,
            title: h.title,
            video_url: h.url || '',
            poster_url: h.poster || '',
            source_url: h.source_url || '',
        });
    }

    const priceText = post.price ? `৳${post.price}` : '';
    const pkgText = Array.isArray(post.package_attributes) ? post.package_attributes.join('  •  ') : '1 Pc • 2 Pcs • 3 Pcs';

    const slidesSpec = [
        { uri: imgUris[0], dur: 4.0, meta: { tag: post.category_name || 'New Arrival', title: post.title, price: priceText, sub: 'অর্ডার করতে ইনবক্স বা কমেন্ট করুন' } },
        ...imgUris.slice(0, 4).map((uri, idx) => ({
            uri,
            dur: 3.0,
            meta: { tag: `Photo ${idx + 1}`, title: post.title, price: priceText, sub: '' },
        })),
        { uri: imgUris[imgUris.length - 1], dur: 4.0, meta: { tag: 'Package Offer', title: pkgText, price: priceText, sub: 'সারা বাংলাদেশে হোম ডেলিভারি' } },
    ];

    for (let i = 0; i < slidesSpec.length; i++) {
        const s = slidesSpec[i];
        const pngPath = path.join(tmpDir, `card_${i}.png`);
        const segPath = path.join(tmpDir, `seg_card_${i}.mp4`);
        await screenshotHtmlCard(browser, buildSlideHtml(s.uri, s.meta), pngPath);
        await runCmd('ffmpeg', [
            '-y',
            '-loop', '1', '-t', s.dur.toFixed(3), '-i', pngPath,
            '-f', 'lavfi', '-t', s.dur.toFixed(3), '-i', 'anullsrc=r=48000:cl=stereo',
            '-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'stillimage', '-pix_fmt', 'yuv420p', '-r', '30', '-video_track_timescale', '30000',
            '-c:a', 'aac', '-b:a', '128k', '-shortest',
            segPath,
        ]);
        segFiles.push(segPath);
        totalDur += s.dur;
    }

    const logoUri = brand.logo_url ? await downloadAsDataUri(brand.logo_url) : null;
    const outroPng = path.join(tmpDir, 'outro.png');
    const outroSeg = path.join(tmpDir, 'seg_outro.mp4');
    await screenshotHtmlCard(browser, buildOutroHtml(brand, logoUri), outroPng);
    await runCmd('ffmpeg', [
        '-y',
        '-loop', '1', '-t', '3.000', '-i', outroPng,
        '-f', 'lavfi', '-t', '3.000', '-i', 'anullsrc=r=48000:cl=stereo',
        '-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'stillimage', '-pix_fmt', 'yuv420p', '-r', '30', '-video_track_timescale', '30000',
        '-c:a', 'aac', '-b:a', '128k', '-shortest',
        outroSeg,
    ]);
    segFiles.push(outroSeg);
    totalDur += 3.0;

    const listPath = path.join(tmpDir, 'concat.txt');
    fs.writeFileSync(listPath, segFiles.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join('\n'));
    const concatMp4 = path.join(tmpDir, 'concat.mp4');
    await runCmd('ffmpeg', ['-y', '-f', 'concat', '-safe', '0', '-i', listPath, '-c', 'copy', concatMp4]);

    const finalDur = await probeDuration(concatMp4, totalDur);
    const audioWav = await buildAudioMixWav(tmpDir, job.audio_tracks || [], finalDur);
    const outMp4 = path.join(tmpDir, 'final_product_reel.mp4');

    if (audioWav) {
        await runCmd('ffmpeg', [
            '-y', '-i', concatMp4, '-i', audioWav,
            '-filter_complex', '[0:a][1:a]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[aout]',
            '-map', '0:v', '-map', '[aout]',
            '-c:v', 'copy', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart',
            outMp4,
        ]);
    } else {
        await runCmd('ffmpeg', ['-y', '-i', concatMp4, '-c', 'copy', '-movflags', '+faststart', outMp4]);
    }

    return { outMp4, usedHooks };
}

async function processPinterestJob(job, browser, tmpDir) {
    const outMp4 = path.join(tmpDir, `pin_${job.pin_id}.mp4`);
    if (job.media_type === 'image') {
        const uri = await downloadAsDataUri(job.source_media_url);
        if (!uri) throw new Error('Failed to download Pinterest image');
        const pngPath = path.join(tmpDir, 'pin_frame.png');
        await screenshotHtmlCard(browser, buildSlideHtml(uri, {}), pngPath);
        const dur = 30.0;
        const audioWav = await buildAudioMixWav(tmpDir, job.audio_tracks || [], dur);
        if (audioWav) {
            await runCmd('ffmpeg', [
                '-y', '-loop', '1', '-t', '30.000', '-i', pngPath, '-i', audioWav,
                '-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'stillimage', '-pix_fmt', 'yuv420p', '-r', '30',
                '-c:a', 'aac', '-b:a', '128k', '-shortest', '-movflags', '+faststart',
                outMp4,
            ]);
        } else {
            await runCmd('ffmpeg', [
                '-y', '-loop', '1', '-t', '30.000', '-i', pngPath,
                '-f', 'lavfi', '-t', '30.000', '-i', 'anullsrc=r=48000:cl=stereo',
                '-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'stillimage', '-pix_fmt', 'yuv420p', '-r', '30',
                '-c:a', 'aac', '-b:a', '96k', '-shortest', '-movflags', '+faststart',
                outMp4,
            ]);
        }
        return { outMp4 };
    }

    const rawVid = path.join(tmpDir, 'pin_raw.mp4');
    await downloadFile(job.source_media_url, rawVid);
    const dur = Math.max(3.0, Math.min(90.0, await probeDuration(rawVid, 15.0)));
    const audioWav = await buildAudioMixWav(tmpDir, job.audio_tracks || [], dur);
    const vf = '[0:v]split=2[bg][fg];[bg]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,boxblur=25:5,eq=brightness=-0.12[bgb];[fg]scale=1015:1612:force_original_aspect_ratio=decrease[fgb];[bgb][fgb]overlay=(W-w)/2:(H-h)/2,fps=30,format=yuv420p[vout]';

    if (audioWav) {
        await runCmd('ffmpeg', [
            '-y', '-i', rawVid, '-i', audioWav,
            '-filter_complex', vf, '-map', '[vout]', '-map', '1:a',
            '-t', dur.toFixed(3),
            '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '24', '-pix_fmt', 'yuv420p',
            '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart',
            outMp4,
        ], 240000);
    } else if (await hasAudioStream(rawVid)) {
        await runCmd('ffmpeg', [
            '-y', '-i', rawVid,
            '-filter_complex', vf, '-map', '[vout]', '-map', '0:a',
            '-t', dur.toFixed(3),
            '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '24', '-pix_fmt', 'yuv420p',
            '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart',
            outMp4,
        ], 240000);
    } else {
        await runCmd('ffmpeg', [
            '-y', '-i', rawVid,
            '-f', 'lavfi', '-t', dur.toFixed(3), '-i', 'anullsrc=r=48000:cl=stereo',
            '-filter_complex', vf, '-map', '[vout]', '-map', '1:a',
            '-t', dur.toFixed(3),
            '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '24', '-pix_fmt', 'yuv420p',
            '-c:a', 'aac', '-b:a', '96k', '-movflags', '+faststart',
            outMp4,
        ], 240000);
    }

    return { outMp4 };
}

async function processViralHookJob(job, tmpDir) {
    const segFiles = [];
    const usedHooks = [];
    let totalDur = 0;
    const vf = '[0:v]split=2[bg][fg];[bg]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,boxblur=25:5,eq=brightness=-0.16[bgb];[fg]scale=1040:1800:force_original_aspect_ratio=decrease[fgb];[bgb][fgb]overlay=(W-w)/2:(H-h)/2,fps=30,format=yuv420p[vout]';

    for (let i = 0; i < (job.hooks || []).length; i++) {
        const h = job.hooks[i];
        const rawPath = path.join(tmpDir, `vh_raw_${i}.mp4`);
        const segPath = path.join(tmpDir, `vh_seg_${i}.mp4`);
        await downloadFile(h.url, rawPath);
        const dur = Math.max(2.0, Math.min(60.0, await probeDuration(rawPath, 8.0)));
        const hasAud = await hasAudioStream(rawPath);
        const args = hasAud
            ? [
                '-y', '-i', rawPath,
                '-filter_complex', `${vf};[0:a]volume=0.35,aresample=48000,aformat=channel_layouts=stereo[aout]`,
                '-map', '[vout]', '-map', '[aout]',
                '-t', dur.toFixed(3),
                '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '24', '-pix_fmt', 'yuv420p', '-video_track_timescale', '30000',
                '-c:a', 'aac', '-b:a', '128k', segPath,
            ]
            : [
                '-y', '-i', rawPath,
                '-f', 'lavfi', '-t', dur.toFixed(3), '-i', 'anullsrc=r=48000:cl=stereo',
                '-filter_complex', vf,
                '-map', '[vout]', '-map', '1:a',
                '-t', dur.toFixed(3),
                '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '24', '-pix_fmt', 'yuv420p', '-video_track_timescale', '30000',
                '-c:a', 'aac', '-b:a', '128k', segPath,
            ];
        await runCmd('ffmpeg', args);
        segFiles.push(segPath);
        totalDur += dur;
        usedHooks.push({
            hook_id: h.id,
            title: h.title,
            video_url: h.url || '',
            poster_url: h.poster || '',
            source_url: h.source_url || '',
        });
        if (totalDur >= 25.0) break;
    }

    if (segFiles.length === 0) throw new Error('No ViralHooks clips prepared');

    const concatMp4 = path.join(tmpDir, 'vh_concat.mp4');
    if (segFiles.length === 1) {
        fs.copyFileSync(segFiles[0], concatMp4);
    } else {
        const listPath = path.join(tmpDir, 'vh_concat.txt');
        fs.writeFileSync(listPath, segFiles.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join('\n'));
        await runCmd('ffmpeg', ['-y', '-f', 'concat', '-safe', '0', '-i', listPath, '-c', 'copy', concatMp4]);
    }

    const finalDur = await probeDuration(concatMp4, totalDur);
    const audioWav = await buildAudioMixWav(tmpDir, job.audio_tracks || [], finalDur);
    const outMp4 = path.join(tmpDir, 'vh_final.mp4');

    if (audioWav) {
        await runCmd('ffmpeg', [
            '-y', '-i', concatMp4, '-i', audioWav,
            '-filter_complex', '[0:a][1:a]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[aout]',
            '-map', '0:v', '-map', '[aout]',
            '-c:v', 'copy', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart',
            outMp4,
        ]);
    } else {
        await runCmd('ffmpeg', ['-y', '-i', concatMp4, '-c', 'copy', '-movflags', '+faststart', outMp4]);
    }

    return { outMp4, usedHooks };
}

async function publishVideoDirectToFacebook(job, mp4Path) {
    const fbPageId = String(job.fb_page_id || job.target_page_id || '').trim();
    const fbToken = String(job.fb_access_token || '').trim();
    if (!fbPageId || !fbToken) {
        return null;
    }

    const buf = fs.readFileSync(mp4Path);
    const sizeMb = (buf.length / (1024 * 1024)).toFixed(2);
    console.log(`[${job.type}] Uploading rendered MP4 (${sizeMb} MB) from GitHub directly to Facebook Page ${fbPageId}...`);

    const fd = new FormData();
    fd.append('source', new Blob([buf], { type: 'video/mp4' }), path.basename(mp4Path));
    fd.append('description', String(job.caption || ''));
    fd.append('access_token', fbToken);

    const fbRes = await fetch(`https://graph.facebook.com/v21.0/${encodeURIComponent(fbPageId)}/videos`, {
        method: 'POST',
        body: fd,
    });
    const text = await fbRes.text();
    let fbData = {};
    try {
        fbData = JSON.parse(text);
    } catch {
        return {
            success: false,
            publish_error: `Facebook HTTP ${fbRes.status}: ${text.slice(0, 200)}`,
            token_expired: false,
        };
    }

    if (fbRes.ok && fbData.id) {
        return {
            success: true,
            fb_post_id: String(fbData.id),
        };
    }

    const errMsg = String(fbData?.error?.message || text || `Facebook HTTP ${fbRes.status}`);
    const errCode = Number(fbData?.error?.code || 0);
    const tokenExpired = errCode === 190 || /expired|invalid.*token|session has expired|error validating access token/i.test(errMsg);
    return {
        success: false,
        publish_error: `Video publish error: ${errMsg}`,
        token_expired: tokenExpired,
    };
}

async function uploadRenderedJob(job, mp4Path, extra = {}) {
    const endpoint = `${APP_URL}/bot/worker/publish?token=${encodeURIComponent(CRON_TOKEN)}`;
    const audioTracks = (job.audio_tracks || []).map((t) => ({
        title: t.title || 'Track',
        artist: t.artist || '',
        source: t.source || '',
        source_url: t.source_url || '',
        playlist_url: t.playlist_url || '',
        playlist_source: t.playlist_source || '',
        track_key: t.track_key || '',
        sound_key: t.sound_key || '',
        url: t.url || '',
    }));

    const directFb = await publishVideoDirectToFacebook(job, mp4Path);
    if (directFb !== null) {
        const res = await fetch(endpoint, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Accept: 'application/json',
                'X-Worker-Source': 'github-actions',
                'X-Job-Type': String(job.type || ''),
            },
            body: JSON.stringify({
                type: job.type,
                target_page_id: job.target_page_id ? String(job.target_page_id) : '',
                post_id: job.post_id ? String(job.post_id) : '',
                pin_id: job.pin_id ? String(job.pin_id) : '',
                caption: job.caption ? String(job.caption) : '',
                fb_post_id: directFb.success ? directFb.fb_post_id : '',
                publish_error: directFb.success ? '' : directFb.publish_error,
                token_expired: Boolean(directFb.token_expired),
                used_hooks: extra.usedHooks || [],
                audio_tracks: audioTracks,
            }),
        });
        const text = await res.text();
        let data = {};
        try {
            data = JSON.parse(text);
        } catch {
            throw new Error(`Callback HTTP ${res.status} non-JSON response: ${text.slice(0, 200)}`);
        }
        if (!res.ok || !data.success) {
            throw new Error(data.message || directFb.publish_error || `Publish failed (HTTP ${res.status})`);
        }
        return data;
    }

    const buf = fs.readFileSync(mp4Path);
    const sizeMb = (buf.length / (1024 * 1024)).toFixed(2);
    console.log(`[${job.type}] Uploading rendered MP4 (${sizeMb} MB) via server...`);

    const fd = new FormData();
    fd.append('video', new Blob([buf], { type: 'video/mp4' }), path.basename(mp4Path));
    fd.append('type', job.type);
    if (job.target_page_id) fd.append('target_page_id', String(job.target_page_id));
    if (job.post_id) fd.append('post_id', String(job.post_id));
    if (job.pin_id) fd.append('pin_id', String(job.pin_id));
    if (job.caption) fd.append('caption', String(job.caption));
    fd.append('used_hooks', JSON.stringify(extra.usedHooks || []));
    fd.append('audio_tracks', JSON.stringify(audioTracks));

    const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
            'X-Worker-Source': 'github-actions',
            'X-File-Size': String(buf.length),
            'X-Job-Type': String(job.type || ''),
            Accept: 'application/json',
        },
        body: fd,
    });
    const text = await res.text();
    let data = {};
    try {
        data = JSON.parse(text);
    } catch {
        throw new Error(`HTTP ${res.status} non-JSON response: ${text.slice(0, 200)}`);
    }
    if (!res.ok || !data.success) {
        throw new Error(data.message || `Upload HTTP ${res.status}`);
    }
    return data;
}

async function main() {
    const jobsRes = await fetch(`${APP_URL}/bot/worker/jobs?token=${encodeURIComponent(CRON_TOKEN)}`, {
        headers: {
            'X-Worker-Source': 'github-actions',
        },
    });
    const payload = await jobsRes.json();
    if (!jobsRes.ok || !payload.success) {
        throw new Error(payload.message || `Failed fetching jobs (HTTP ${jobsRes.status})`);
    }

    const jobs = Array.isArray(payload.jobs) ? payload.jobs : [];
    const brand = payload.brand || {};
    console.log(`Fetched ${jobs.length} job(s).`);
    if (jobs.length === 0) return;

    const browser = await puppeteer.launch({
        headless: 'new',
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
    });

    try {
        for (const job of jobs) {
            const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reel-worker-'));
            try {
                let result;
                if (job.type === 'product_reel') {
                    result = await processProductReel(job, brand, browser, tmpDir);
                } else if (job.type === 'pinterest') {
                    result = await processPinterestJob(job, browser, tmpDir);
                } else if (job.type === 'viralhook') {
                    result = await processViralHookJob(job, tmpDir);
                } else {
                    continue;
                }
                const pub = await uploadRenderedJob(job, result.outMp4, result);
                console.log(`[${job.type}] Published:`, pub.message || pub.post_id || 'OK');
            } catch (err) {
                console.error(`[${job.type}] Failed:`, err.message);
            } finally {
                fs.rmSync(tmpDir, { recursive: true, force: true });
            }
        }
    } finally {
        await browser.close();
    }
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
