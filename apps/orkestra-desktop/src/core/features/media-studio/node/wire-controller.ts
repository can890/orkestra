import { createController, type Controller } from '@orkestra/wire/rpc';
import { mediaStudioContract } from '@core/features/media-studio/api/contract';
import type { MediaStudioService } from './media-studio-service';

export function createMediaStudioWireController(service: MediaStudioService): Controller {
  return createController(mediaStudioContract, {
    catalog: () => service.catalog(),
    status: (input) => service.status(input),
    bootstrap: (input) => service.bootstrap(input),
    stopServer: (input) => service.stopServer(input),
    toggleAiOnMain: (input) => service.toggleAiOnMain(input),
    assignMainMachine: (input) => service.assignMainMachine(input),
    downloadPreset: (input) => service.downloadPreset(input),
    deletePreset: (input) => service.deletePreset(input),
    downloadCustomLora: (input) => service.downloadCustomLora(input),
    generate: (input) => service.generate(input),
    cancelGeneration: (input) => service.cancelGeneration(input),
    listGallery: () => service.listGallery(),
    deleteGalleryItem: (input) => service.deleteGalleryItem(input),
    readGalleryMedia: (input) => service.readGalleryMedia(input),
    pickImage: () => service.pickImage(),
    revealOutput: (input) => service.revealOutput(input),
    openComfyUi: (input) => service.openComfyUi(input),
  });
}
