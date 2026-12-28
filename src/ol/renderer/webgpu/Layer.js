/**
 * @module ol/renderer/webgpu/Layer
 */
import {asArray} from '../../color.js';
import {warn} from '../../console.js';
import RenderEvent from '../../render/Event.js';
import RenderEventType from '../../render/EventType.js';
import {getResolvedRenderer} from '../../renderer.js';
import {getUid} from '../../util.js';
import {
  addDeviceLostListener,
  getCurrentDevice,
  isWebGPUAvailable,
  removeDeviceLostListener,
  requestDevice,
} from '../../webgpu/Device.js';
import WebGPUHelper from '../../webgpu/Helper.js';
import LayerRenderer from '../Layer.js';

/**
 * @template {import("../../layer/Layer.js").default} LayerType
 * @extends {LayerRenderer<LayerType>}
 */
class WebGPULayerRenderer extends LayerRenderer {
  /**
   * @param {LayerType} layer Layer.
   */
  constructor(layer) {
    super(layer);

    /**
     * @type {WebGPUHelper|undefined}
     * @protected
     */
    this.helper;

    /**
     * A device request made by this renderer has not settled yet.
     * @private
     * @type {boolean}
     */
    this.deviceRequestPending_ = false;

    /**
     * The last device request failed. The next frame tries again, and only
     * the first failure in a row is reported.
     * @private
     * @type {boolean}
     */
    this.deviceRequestFailed_ = false;

    /**
     * Renders the layer again after the device is lost, so a replacement is
     * requested without waiting for something else to trigger a frame.
     * @private
     */
    this.onDeviceLost_ = () => {
      this.getLayer()?.changed();
    };

    /**
     * `onDeviceLost_` is registered. Only renderers that use the device are,
     * so a released renderer is not referenced from the device module.
     * @private
     * @type {boolean}
     */
    this.watchingDevice_ = false;

    /**
     * Source and key seen by `sourceRefreshed()`.
     * @private
     * @type {string|undefined}
     */
    this.refreshIdentity_ = undefined;

    /**
     * Source revision seen by `sourceRefreshed()`.
     * @private
     * @type {number}
     */
    this.refreshRevision_ = 0;
  }

  /**
   * Whether the source changed since the last call without changing its key,
   * as it does on `refresh()`.
   * @param {import("../../source/Tile.js").default} source Source.
   * @return {boolean} The source was refreshed.
   * @protected
   */
  sourceRefreshed(source) {
    const identity = getUid(source) + '\n' + source.getKey();
    const revision = source.getRevision();
    const refreshed =
      this.refreshIdentity_ === identity && this.refreshRevision_ !== revision;
    this.refreshIdentity_ = identity;
    this.refreshRevision_ = revision;
    return refreshed;
  }

  /**
   * @private
   */
  watchDevice_() {
    if (this.watchingDevice_) {
      return;
    }
    this.watchingDevice_ = true;
    addDeviceLostListener(this.onDeviceLost_);
  }

  /**
   * Requests the shared device and renders the layer again once it is ready.
   * @private
   */
  requestDevice_() {
    if (this.deviceRequestPending_) {
      return;
    }
    this.watchDevice_();
    this.deviceRequestPending_ = true;
    this.updateReady();
    requestDevice().then(
      () => {
        this.deviceRequestPending_ = false;
        this.deviceRequestFailed_ = false;
        this.updateReady();
        this.getLayer()?.changed();
      },
      (error) => {
        this.deviceRequestPending_ = false;
        this.updateReady();
        if (!this.deviceRequestFailed_) {
          warn(
            'WebGPU device request failed, retrying on the next frame:',
            error,
          );
        }
        this.deviceRequestFailed_ = true;
      },
    );
  }

  /**
   * Whether geometry is still being built off the main thread, or images it
   * needs are still loading.
   * @return {boolean} Work is pending.
   * @protected
   */
  hasPendingWork() {
    return false;
  }

  /**
   * Keeps the map from reporting `rendercomplete` while the device, the
   * geometry or the images for this layer are still on their way. Call it
   * whenever any of them changes.
   * @protected
   */
  updateReady() {
    this.ready = !this.deviceRequestPending_ && !this.hasPendingWork();
  }

  /**
   * @protected
   */
  removeHelper() {
    if (!this.helper) {
      return;
    }
    this.helper.dispose();
    this.helper = undefined;
  }

  /**
   * Releases the GPU resources and the shared canvas, and stops listening for
   * device loss. The renderer is then not referenced from anywhere but its
   * layer, so a layer that was removed from the map can be garbage collected
   * without being disposed.
   * @override
   */
  releaseResources() {
    this.clearCache();
    this.removeHelper();
    this.watchingDevice_ = false;
    removeDeviceLostListener(this.onDeviceLost_);
  }

  /**
   * @param {import("../../Map.js").FrameState} frameState Frame state.
   * @return {boolean} Ready.
   * @override
   */
  prepareFrame(frameState) {
    if (!isWebGPUAvailable() || getResolvedRenderer('webgpu') === 'canvas') {
      return false;
    }
    if (!this.hasSource(frameState)) {
      return false;
    }
    if (!getCurrentDevice()) {
      this.requestDevice_();
      return false;
    }

    const group = canvasGroupFor(frameState, this);
    const canvasCacheKey =
      'map/' + frameState.mapId + '/group/' + group.groupNumber;

    if (
      !this.helper ||
      !this.helper.canvasCacheKeyMatches(canvasCacheKey) ||
      this.helper.needsToBeRecreated()
    ) {
      this.removeHelper();
      this.helper = new WebGPUHelper({canvasCacheKey});
      this.watchDevice_();
      if (group.className) {
        this.helper.getElement().className = group.className;
      }
      this.afterHelperCreated();
    }
    this.helper.resetContext2D(frameState);

    // The element composites the finished layer. Baking the opacity into each
    // draw would blend a background with the features on top of it, and
    // overlapping translucent features with each other.
    this.helper.getElement().style.opacity =
      group.opacity === 1 ? '' : String(group.opacity);

    return this.prepareFrameInternal(frameState);
  }

  /**
   * @param {import("../../Map.js").FrameState} frameState Frame state.
   * @return {boolean} The layer has a source to render.
   * @protected
   */
  hasSource(frameState) {
    return !!this.getLayer().getRenderSource();
  }

  /**
   * @param {import("../../Map.js").FrameState} frameState Frame state.
   * @return {string|undefined} Background color.
   * @protected
   */
  getBackground(frameState) {
    let background = this.getLayer().getBackground();
    if (typeof background === 'function') {
      background = background(frameState.viewState.resolution);
    }
    return background || undefined;
  }

  /**
   * Premultiplied RGBA in 0..1 for the frame clear. Translucent geometry is
   * blended in the render pass, so the clear has to be the layer background
   * rather than transparent black, which would composite those fills over white.
   * The layer opacity is on the canvas element, so the clear is the background
   * at its own alpha. A shared canvas fades nothing here.
   * @param {import("../../Map.js").FrameState} frameState Frame state.
   * @return {Array<number>|undefined} Clear color, or undefined for transparent.
   * @protected
   */
  getClearColor(frameState) {
    const background = this.getBackground(frameState);
    if (!background) {
      return undefined;
    }
    const color = asArray(background);
    const alpha = color[3] === undefined ? 1 : color[3];
    return [
      (color[0] / 255) * alpha,
      (color[1] / 255) * alpha,
      (color[2] / 255) * alpha,
      alpha,
    ];
  }

  /**
   * @protected
   */
  afterHelperCreated() {}

  /**
   * @param {import("../../Map.js").FrameState} frameState Frame state.
   * @return {boolean} Ready.
   * @protected
   */
  prepareFrameInternal(frameState) {
    return true;
  }

  /**
   * @protected
   */
  clearCache() {}

  /**
   * @param {import("../../render/EventType.js").default} type Type.
   * @param {import("../../Map.js").FrameState} frameState Frame state.
   * @private
   */
  dispatchRenderEvent_(type, frameState) {
    const layer = this.getLayer();
    const helper = this.helper;
    if (!helper || !layer.hasListener(type)) {
      return;
    }
    const pixelRatio = frameState.pixelRatio;
    const event = new RenderEvent(
      type,
      [pixelRatio, 0, 0, pixelRatio, 0, 0],
      frameState,
    );
    Object.defineProperty(event, 'context', {
      get: () => helper.getContext2D(frameState),
    });
    layer.dispatchEvent(event);
  }

  /**
   * @param {import("../../Map.js").FrameState} frameState Frame state.
   * @protected
   */
  preRender(frameState) {
    this.dispatchRenderEvent_(RenderEventType.PRERENDER, frameState);
  }

  /**
   * @param {import("../../Map.js").FrameState} frameState Frame state.
   * @protected
   */
  postRender(frameState) {
    this.dispatchRenderEvent_(RenderEventType.POSTRENDER, frameState);
  }

  /**
   * @param {import("../../Map.js").FrameState} frameState Frame state.
   * @override
   */
  finishFrame(frameState) {
    this.helper?.flushToContext2D(frameState);
  }

  /**
   * @override
   */
  disposeInternal() {
    this.releaseResources();
    super.disposeInternal();
  }
}

/**
 * Which shared canvas a WebGPU layer draws on.
 *
 * Adjacent WebGPU layers share one, unless one of them has an opacity other
 * than 1. That layer's canvas element composites the finished layer, and
 * sharing it would fade the neighbours as well.
 *
 * @param {import("../../Map.js").FrameState} frameState Frame state.
 * @param {WebGPULayerRenderer<import("../../layer/Layer.js").default>} renderer Renderer to place.
 * @return {{groupNumber: number, className: string|undefined, opacity: number}} Group.
 */
export function canvasGroupFor(frameState, renderer) {
  let incrementGroup = true;
  let groupNumber = -1;
  /** @type {string|undefined} */
  let className;
  let previousPartial = false;
  for (let i = 0, ii = frameState.layerStatesArray.length; i < ii; ++i) {
    const layerState = frameState.layerStatesArray[i];
    const layer = /** @type {import("../../layer/Layer.js").default} */ (
      layerState.layer
    );
    const layerRenderer = layer.getRenderer();
    if (!(layerRenderer instanceof WebGPULayerRenderer)) {
      incrementGroup = true;
      previousPartial = false;
      continue;
    }
    const layerClassName = layer.getClassName();
    const partial = layerState.opacity !== 1;
    if (
      incrementGroup ||
      layerClassName !== className ||
      partial ||
      previousPartial
    ) {
      ++groupNumber;
      incrementGroup = false;
    }
    className = layerClassName;
    previousPartial = partial;
    if (layerRenderer === renderer) {
      return {groupNumber, className, opacity: layerState.opacity};
    }
  }
  return {groupNumber, className, opacity: 1};
}

export default WebGPULayerRenderer;
