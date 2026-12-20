import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { S3Client, PutObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import { LambdaClient, InvokeCommand } from '@aws-sdk/client-lambda';
import { Jimp } from 'jimp';
import catalogue from './paintings.json';
import { PANEL_HEIGHT, PANEL_WIDTH, artSizeFor, toPhotoPainterPng } from './photopainter.js';

const s3 = new S3Client();
const lambdaClient = new LambdaClient();

const USED_KEY = 'state/used-paintings.json';
/** Width asked of Commons. Twice the panel's, so the downscale is clean. */
const SOURCE_WIDTH = 1600;
/** A painting whose file will not download or decode is skipped for another. */
const MAX_CANDIDATES = 4;
// Wikimedia asks automated clients to say what they are.
const USER_AGENT = 'daily-painting-frame/1.0 (personal e-ink picture frame; one image a day)';

interface Painting {
  id: string;        // Wikidata item
  title: string;     // ASCII: the frame's fonts are 7-bit
  artist: string;
  year: string;
  file: string;      // Wikimedia Commons file name
  sitelinks: number;
  width: number;
  height: number;
}

/**
 * The frame stands in landscape. A portrait painting shown whole fills barely
 * half of it, with a white margin either side wider than the picture looks
 * good in, so only paintings that cover most of the panel are shown.
 */
const MIN_PANEL_COVERAGE = 0.8;

function fillsPanel(painting: Painting): boolean {
  const size = artSizeFor(painting.width, painting.height);
  return (size.width * size.height) / (PANEL_WIDTH * PANEL_HEIGHT) >= MIN_PANEL_COVERAGE;
}

const PAINTINGS = (catalogue as Painting[]).filter(fillsPanel);

async function getUsed(bucket: string): Promise<string[]> {
  try {
    const obj = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: USED_KEY }));
    const arr = JSON.parse((await obj.Body?.transformToString()) ?? '[]');
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

async function putUsed(bucket: string, used: string[]): Promise<void> {
  await s3.send(new PutObjectCommand({
    Bucket: bucket,
    Key: USED_KEY,
    Body: JSON.stringify(used),
    ContentType: 'application/json',
  }));
}

/** Random paintings not shown yet; the whole catalogue again once it runs out. */
function pickCandidates(used: string[], count: number): Painting[] {
  const seen = new Set(used);
  let pool = PAINTINGS.filter((p) => !seen.has(p.id));
  if (pool.length === 0) pool = [...PAINTINGS];
  const picked: Painting[] = [];
  while (picked.length < count && pool.length > 0) {
    picked.push(pool.splice(Math.floor(Math.random() * pool.length), 1)[0]!);
  }
  return picked;
}

function commonsUrl(file: string): string {
  return `https://commons.wikimedia.org/wiki/Special:FilePath/${encodeURIComponent(file)}?width=${SOURCE_WIDTH}`;
}

async function fetchPainting(painting: Painting): Promise<Buffer> {
  const response = await fetch(commonsUrl(painting.file), {
    headers: { 'User-Agent': USER_AGENT },
    redirect: 'follow',
  });
  if (!response.ok) throw new Error(`Commons returned HTTP ${response.status} for ${painting.file}`);
  return Buffer.from(await response.arrayBuffer());
}

async function publish(bucket: string, dateStr: string, painting: Painting, source: Buffer): Promise<void> {
  // PNG, not JPEG: the picture is dithered to the panel's six colours, and
  // JPEG would smear it back off-palette.
  const { png, size } = await toPhotoPainterPng(source);
  const photopainterKey = `images/${dateStr}/image-photopainter.png`;
  await s3.send(new PutObjectCommand({
    Bucket: bucket,
    Key: photopainterKey,
    Body: png,
    ContentType: 'image/png',
    CacheControl: 'public, max-age=86400',
  }));
  console.log(`Uploaded: ${photopainterKey} (${size.width}x${size.height}, ${png.length} bytes)`);

  // The undithered painting, for the website. display-api also looks for
  // image.jpg to decide whether a day exists at all.
  const preview = await Jimp.read(source);
  preview.scaleToFit({ w: 1280, h: 800 });
  const imageKey = `images/${dateStr}/image.jpg`;
  await s3.send(new PutObjectCommand({
    Bucket: bucket,
    Key: imageKey,
    Body: await preview.getBuffer('image/jpeg', { quality: 88 }),
    ContentType: 'image/jpeg',
    CacheControl: 'public, max-age=86400',
  }));

  const metadata = {
    date: dateStr,
    title: painting.title,
    artist: painting.artist,
    year: painting.year,
    wikidata_id: painting.id,
    source_url: `https://commons.wikimedia.org/wiki/File:${encodeURIComponent(painting.file)}`,
    photopainter_image_key: photopainterKey,
    art_width: size.width,
    art_height: size.height,
    generated_at: new Date().toISOString(),
  };
  await s3.send(new PutObjectCommand({
    Bucket: bucket,
    Key: `images/${dateStr}/metadata.json`,
    Body: JSON.stringify(metadata, null, 2),
    ContentType: 'application/json',
    CacheControl: 'public, max-age=86400',
  }));
}

export const handler = async (event?: APIGatewayProxyEventV2): Promise<void | APIGatewayProxyResultV2> => {
  const bucketName = process.env.DAILY_PAINTING_IMAGES_BUCKET_NAME!;
  const isApiCall = event?.requestContext?.http !== undefined;

  // API Gateway caps an integration at 30 s. An HTTP call re-invokes this
  // function asynchronously and answers 202 at once. A body of
  // {"id":"Q12418"} asks for one particular painting from the catalogue.
  if (isApiCall) {
    let wantedId: string | undefined;
    try {
      wantedId = JSON.parse(event?.body || '{}').id;
    } catch {
      wantedId = undefined;
    }
    if (wantedId && !PAINTINGS.some((p) => p.id === wantedId)) {
      return {
        statusCode: 404,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ error: `${wantedId} is not in the catalogue` }),
      };
    }
    await lambdaClient.send(new InvokeCommand({
      FunctionName: process.env.AWS_LAMBDA_FUNCTION_NAME!,
      InvocationType: 'Event',
      Payload: Buffer.from(JSON.stringify({ _async: true, id: wantedId })),
    }));
    return {
      statusCode: 202,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'Picking a painting; reload in ~30s' }),
    };
  }

  const dateStr = new Date().toISOString().split('T')[0]!;
  const wantedId = (event as any)?.id as string | undefined;
  const used = await getUsed(bucketName);
  const wanted = PAINTINGS.find((p) => p.id === wantedId);
  const candidates = wanted ? [wanted] : pickCandidates(used, MAX_CANDIDATES);
  console.log(`Daily painting for ${dateStr}: ${used.length} of ${PAINTINGS.length} shown so far`);

  let lastError: unknown;
  for (const painting of candidates) {
    try {
      const source = await fetchPainting(painting);
      await publish(bucketName, dateStr, painting, source);
      const remaining = PAINTINGS.some((p) => !used.includes(p.id) && p.id !== painting.id);
      // Start the catalogue over once every painting has had its day.
      await putUsed(bucketName, remaining ? [...used.filter((id) => id !== painting.id), painting.id] : [painting.id]);
      console.log(`Done: ${painting.title} - ${painting.artist} (${painting.id})`);
      return;
    } catch (err) {
      lastError = err;
      console.error(`Skipping ${painting.title} (${painting.id}):`, err);
    }
  }
  throw new Error(`No painting could be prepared: ${String(lastError)}`);
};
