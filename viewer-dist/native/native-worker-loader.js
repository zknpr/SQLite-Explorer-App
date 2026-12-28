// The native sidecar's entry, written by scripts/build-viewer.mjs (viewer/scripts/lib/native-image.mjs).
// Runs the worker from native-worker-desktop.bytecode if it is the image the build made, else from native-worker-desktop.js.
import { createHash } from 'tjs:hashing';

const IMAGE_BYTES = 514773;
const IMAGE_SHA512 = 'a8d3efebab154d43482b5ffc42f104103a7709558797b03b619dccf6e8f0c766b66962d7389494c062150de4724eac8333364e378d41d5d339f3cb5a37f84cc0';

async function readImage() {
    const here = import.meta.dirname;
    if (typeof here !== 'string') return 'the loader has no folder';
    let bytes;
    try {
        bytes = await tjs.readFile(here + '/native-worker-desktop.bytecode');
    } catch (error) {
        return 'it cannot be read: ' + (error?.message ?? error);
    }
    if (bytes.length !== IMAGE_BYTES) return 'it holds ' + bytes.length + ' bytes, not ' + IMAGE_BYTES;
    if (createHash('sha512').update(bytes).digest() !== IMAGE_SHA512) return 'its SHA-512 is not the one the build wrote';
    try {
        return { module: tjs.engine.deserialize(bytes) };
    } catch (error) {
        return 'QuickJS refused it: ' + (error?.message ?? error);
    }
}

const image = await readImage();
if (typeof image === 'string') {
    const imageOnly = tjs.env.SQLX_NATIVE_IMAGE_ONLY === '1';
    console.error('[native-worker-loader] the bytecode image is not used: ' + image.replace(/\s+/g, ' ').slice(0, 240) +
        (imageOnly ? '; SQLX_NATIVE_IMAGE_ONLY is set, exiting' : '; running native-worker-desktop.js'));
    if (imageOnly) tjs.exit(4);
    await import('./native-worker-desktop.js');
} else {
    if (tjs.engine.gc.threshold < 16777216) tjs.engine.gc.threshold = 16777216;
    await tjs.engine.evalBytecode(image.module);
}
