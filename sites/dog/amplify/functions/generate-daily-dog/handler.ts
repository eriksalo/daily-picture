import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { S3Client, PutObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import { LambdaClient, InvokeCommand } from '@aws-sdk/client-lambda';
import { GoogleGenAI } from '@google/genai';
import { Jimp } from 'jimp';
import {
  getDogSelectionPrompt,
  getColorImagePrompt,
  type DogSelection,
} from './prompts.js';

const s3 = new S3Client();
const lambdaClient = new LambdaClient();

const IMAGE_MODEL = 'gemini-3.1-flash-lite-image';
const USED_KEY = 'state/used-breeds.json';

async function withRetry<T>(fn: () => Promise<T>, label: string, maxRetries = 3): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (err: any) {
      lastErr = err;
      const msg = String(err?.message ?? err);
      const status = err?.status ?? err?.code;
      const isTransient =
        /service unavailable|overloaded|temporarily unavailable|deadline exceeded|\bunavailable\b|rate.?limit|\b(429|500|502|503|504)\b/i.test(msg) ||
        [429, 500, 502, 503, 504].includes(Number(status));
      if (!isTransient || attempt === maxRetries) throw err;
      const delayMs = Math.min(1000 * 2 ** attempt, 16000) + Math.floor(Math.random() * 500);
      console.warn(`[retry] ${label} attempt ${attempt + 1}/${maxRetries + 1} failed (${msg.substring(0, 120)}); retrying in ${delayMs}ms`);
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw lastErr;
}

async function getUsedBreeds(bucket: string): Promise<string[]> {
  try {
    const obj = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: USED_KEY }));
    const text = await obj.Body?.transformToString();
    const arr = JSON.parse(text ?? '[]');
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

async function recordUsedBreed(bucket: string, breed: string): Promise<void> {
  const used = await getUsedBreeds(bucket);
  if (!used.includes(breed)) used.push(breed);
  await s3.send(new PutObjectCommand({
    Bucket: bucket,
    Key: USED_KEY,
    Body: JSON.stringify(used, null, 2),
    ContentType: 'application/json',
  }));
}

export const handler = async (event?: APIGatewayProxyEventV2): Promise<void | APIGatewayProxyResultV2> => {
  const bucketName = process.env.DAILY_DOG_IMAGES_BUCKET_NAME!;
  const isApiCall = event?.requestContext?.http !== undefined;
  const isAsyncTrigger = (event as any)?._async === true;

  // Fire-and-forget: API Gateway has a 30s integration cap, but generation
  // takes 30-60s. When invoked synchronously via HTTP API, re-invoke self
  // asynchronously and return 202 immediately.
  if (isApiCall && !isAsyncTrigger) {
    await lambdaClient.send(new InvokeCommand({
      FunctionName: process.env.AWS_LAMBDA_FUNCTION_NAME!,
      InvocationType: 'Event',
      Payload: Buffer.from(JSON.stringify({ _async: true })),
    }));
    return {
      statusCode: 202,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'Generation started; reload in ~60s' }),
    };
  }

  const ai = new GoogleGenAI({ apiKey: process.env.GOOGLE_API_KEY });

  const today = new Date();
  const dateStr = today.toISOString().split('T')[0]!;

  console.log(`Generating daily dog for ${dateStr}`);

  try {
    const usedBreeds = await getUsedBreeds(bucketName);
    console.log(`Found ${usedBreeds.length} previously used breeds`);

    const maxRetries = 6;
    const rejectedBreeds: string[] = [];
    let dog: DogSelection | null = null;

    for (let attempt = 0; attempt < maxRetries; attempt++) {
      const selectionResponse = await withRetry(() => ai.models.generateContent({
        model: 'gemini-3-flash-preview',
        contents: getDogSelectionPrompt(usedBreeds) + (rejectedBreeds.length > 0
          ? `

You just proposed ${rejectedBreeds.join(', ')}, which are on the used list. Pick a different breed that is NOT on that list - go more obscure.`
          : ''),
        config: {
          temperature: 1.0,
          maxOutputTokens: 1000,
          thinkingConfig: { thinkingBudget: 0 },
          responseMimeType: 'application/json',
          responseSchema: {
            type: 'OBJECT',
            properties: {
              breed: { type: 'STRING' },
              breed_group: { type: 'STRING' },
              origin: { type: 'STRING' },
              temperament: { type: 'STRING' },
              fun_facts: { type: 'ARRAY', items: { type: 'STRING' } },
              overlay_fact: { type: 'STRING' },
              image_prompt: { type: 'STRING' },
            },
            required: ['breed', 'breed_group', 'origin', 'temperament', 'fun_facts', 'overlay_fact', 'image_prompt'],
          },
        },
      }), 'dog selection');

      const outputParts = selectionResponse.candidates?.[0]?.content?.parts ?? [];
      const selectionText = outputParts.filter((p: any) => p.text && !p.thought).map((p: any) => p.text).join('');

      let candidate: DogSelection;
      try {
        candidate = JSON.parse(selectionText);
      } catch (parseErr) {
        console.error(`Attempt ${attempt + 1}: JSON parse failed:`, selectionText.substring(0, 200));
        continue;
      }

      if (usedBreeds.includes(candidate.breed)) {
        console.log(`Attempt ${attempt + 1}: Gemini picked already-used "${candidate.breed}", retrying`);
        rejectedBreeds.push(candidate.breed);
        continue;
      }

      dog = candidate;
      break;
    }

    if (!dog) {
      throw new Error('Failed to pick a new breed after retries');
    }

    console.log(`Selected: ${dog.breed}`);

    // Colour only: one render per day. The 960x540 default variant is a resize
    // of the same image, not a second (grayscale) generation.
    const colorPrompt = getColorImagePrompt(dog.image_prompt, dog.breed, dog.overlay_fact);
    const colorResponse = await withRetry(() => ai.models.generateContent({
      model: IMAGE_MODEL,
      contents: colorPrompt,
      config: {
        responseModalities: ['IMAGE'],
        imageConfig: { aspectRatio: '16:9' },
      },
    }), 'color image');

    const colorParts = colorResponse.candidates?.[0]?.content?.parts ?? [];
    const colorImagePart = colorParts.find((p: any) => p.inlineData?.mimeType?.startsWith('image/'));
    if (!colorImagePart?.inlineData?.data) throw new Error('Gemini returned no color image data');
    const colorBuffer = Buffer.from(colorImagePart.inlineData.data, 'base64');

    const variants = [
      { key: `images/${dateStr}/image.jpg`, w: 960, h: 540, quality: 85 },
      { key: `images/${dateStr}/image-frameo.jpg`, w: 1280, h: 800, quality: 90 },
    ];
    for (const variant of variants) {
      const image = await Jimp.read(colorBuffer);
      image.cover({ w: variant.w, h: variant.h });
      await s3.send(new PutObjectCommand({
        Bucket: bucketName,
        Key: variant.key,
        Body: await image.getBuffer('image/jpeg', { quality: variant.quality }),
        ContentType: 'image/jpeg',
        CacheControl: 'public, max-age=86400',
      }));
      console.log(`Uploaded: ${variant.key}`);
    }
    const frameoImageKey = `images/${dateStr}/image-frameo.jpg`;

    const metadata = {
      date: dateStr,
      breed: dog.breed,
      breed_group: dog.breed_group,
      origin: dog.origin,
      temperament: dog.temperament,
      fun_facts: dog.fun_facts,
      overlay_fact: dog.overlay_fact,
      frameo_image_key: frameoImageKey,
      generated_at: new Date().toISOString(),
    };

    await s3.send(new PutObjectCommand({
      Bucket: bucketName,
      Key: `images/${dateStr}/metadata.json`,
      Body: JSON.stringify(metadata, null, 2),
      ContentType: 'application/json',
      CacheControl: 'public, max-age=86400',
    }));

    await recordUsedBreed(bucketName, dog.breed);
    console.log(`Done: ${dog.breed}`);

    if (isApiCall) {
      return {
        statusCode: 200,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: 'Dog image generated successfully',
          date: dateStr,
          breed: dog.breed,
          breed_group: dog.breed_group,
        }),
      };
    }
  } catch (err) {
    console.error('Generation failed:', err);
    if (isApiCall) {
      return {
        statusCode: 500,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ error: String(err) }),
      };
    }
    throw err;
  }
};
