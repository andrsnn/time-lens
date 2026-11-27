export type Moment = {
  id: string;
  year: number;
  title: string;
  caption: string;
  editPrompt: string;
};

export type ContextRequest = {
  lat: number;
  lon: number;
  accuracy?: number;
  heading?: number | null;
  period?: string; // optional: the period or exact year to use instead of a random one
  image?: string; // base64 JPEG of the captured frame, so the prompt writer sees what is in view
};

export type ContextResponse = {
  place: string;
  moments: Moment[]; // 3-5, sorted newest to oldest
};

export type Tier = 1 | 2 | 3;

export type GenerateRequest = {
  image: string; // base64 JPEG, no data: prefix
  width: number; // pixel size of the sent JPEG
  height: number;
  prompt: string;
  tier: Tier;
  seed: number;
};

export type GenerateResponse = {
  image: string; // data:image/jpeg;base64,...
  ms: number; // total server time
  runpodMs: number; // RunPod executionTime
  tier: Tier;
};

export type ApiError = { error: string };
