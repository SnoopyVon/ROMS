import {
  classifyFaceSimilarity,
  faceDescriptorDistance,
} from "../face-login/validation.ts";

export const DUPLICATE_FACE_MESSAGE =
  "This face is already registered and cannot be registered again.";

export function hasDuplicateFaceDescriptor(
  candidate: number[],
  storedDescriptors: readonly unknown[],
): boolean {
  return storedDescriptors.some((storedDescriptor) =>
    classifyFaceSimilarity(
      faceDescriptorDistance(candidate, storedDescriptor),
    ) === "match"
  );
}
