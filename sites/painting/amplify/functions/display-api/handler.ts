import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { S3Client, GetObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

const s3 = new S3Client();

export const handler = async (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> => {
  const bucketName = process.env.DAILY_PAINTING_IMAGES_BUCKET_NAME!;

  const deviceId = event.headers?.['x-device-id'] ?? 'unknown';
  const device = event.queryStringParameters?.device;
  const isPhotoPainter = device === 'photopainter';
  console.log(`Request from device ${deviceId}${device ? ` (${device})` : ''}`);
  const h = event.headers ?? {};
  // One line per frame wake: the battery and health record for the frame.
  console.log(`Telemetry ${deviceId} battery=${h['x-battery-voltage'] ?? '?'}V fw=${h['x-firmware-version'] ?? '?'} rssi=${h['x-wifi-rssi'] ?? '?'} ${h['x-diag'] ?? ''}`);

  const today = new Date().toISOString().split('T')[0]!;
  const yesterday = new Date(Date.now() - 86400000).toISOString().split('T')[0]!;

  let dateStr = today;
  if (!(await objectExists(bucketName, `images/${dateStr}/image.jpg`))) {
    dateStr = yesterday;
    if (!(await objectExists(bucketName, `images/${dateStr}/image.jpg`))) {
      return {
        statusCode: 404,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ error: 'No painting available' }),
      };
    }
  }

  // The undithered painting by default (the website); the frame asks for the
  // PNG made for its panel.
  let imageKey = `images/${dateStr}/image.jpg`;
  const photopainterKey = `images/${dateStr}/image-photopainter.png`;
  if (isPhotoPainter && await objectExists(bucketName, photopainterKey)) {
    imageKey = photopainterKey;
  }

  let metadata: any = { date: dateStr, title: '', artist: '', year: '', generated_at: '' };
  try {
    const metadataObj = await s3.send(new GetObjectCommand({
      Bucket: bucketName,
      Key: `images/${dateStr}/metadata.json`,
    }));
    const metadataStr = await metadataObj.Body?.transformToString();
    if (metadataStr) metadata = JSON.parse(metadataStr);
  } catch {
    console.warn(`Metadata not found for ${dateStr}`);
  }

  const imageUrl = await getSignedUrl(
    s3,
    new GetObjectCommand({ Bucket: bucketName, Key: imageKey }),
    { expiresIn: 3600 },
  );

  return {
    statusCode: 200,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' },
    body: JSON.stringify({
      image_url: imageUrl,
      date: metadata.date,
      title: metadata.title,
      artist: metadata.artist,
      year: metadata.year,
      source_url: metadata.source_url ?? '',
      // Changes on every regeneration, unlike `date`. The frame compares it
      // to decide whether the picture on its glass is still the current one.
      generated_at: metadata.generated_at ?? '',
      refresh_rate: 86400,
    }),
  };
};

async function objectExists(bucket: string, key: string): Promise<boolean> {
  try {
    await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    return true;
  } catch {
    return false;
  }
}
