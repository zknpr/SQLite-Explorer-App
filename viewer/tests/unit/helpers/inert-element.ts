/**
 * An element that takes anything and does nothing, for a test that lets the
 * grid draw itself and looks at something else.
 */
const inertElement: any = new Proxy(function () {}, {
    get: (_target, key) => (key === Symbol.toPrimitive ? () => '' : key === 'contains' ? () => false : inertElement),
    set: () => true,
    apply: () => inertElement
});

/** What a stub document needs for the grid to be drawn. */
export const inertDrawing = {
    createElement: () => inertElement,
    createDocumentFragment: () => inertElement,
    createTextNode: () => inertElement
};
