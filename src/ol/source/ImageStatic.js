/**
 * @module ol/source/ImageStatic
 */

import ImageWrapper, {decode} from '../Image.js';
import EventType from '../events/EventType.js';
import {getCenter, intersects} from '../extent.js';
import {equivalent, transformExtent} from '../proj.js';
import ImageSource, {defaultImageLoadFunction} from './Image.js';
import {createLoader} from './static.js';

/**
 * @typedef {Object} Options
 * @property {import("./Source.js").AttributionLike} [attributions] Attributions.
 * @property {null|string} [crossOrigin] The `crossOrigin` attribute for loaded images.  Note that
 * you must provide a `crossOrigin` value if you want to access pixel data with the Canvas renderer.
 * See https://developer.mozilla.org/en-US/docs/Web/HTML/CORS_enabled_image for more detail.
 * @property {ReferrerPolicy} [referrerPolicy] The `referrerPolicy` property for loaded images.
 * @property {import("../extent.js").Extent} imageExtent Extent of the image in map coordinates.
 * This is the [left, bottom, right, top] map coordinates of your image.
 * @property {import("../Image.js").LoadFunction} [imageLoadFunction] Optional function to load an image given a URL.
 * @property {boolean} [interpolate=true] Use interpolated values when resampling.  By default,
 * linear interpolation is used when resampling.  Set to false to use the nearest neighbor instead.
 * @property {import("../proj.js").ProjectionLike} [projection] Projection. Default is the view projection.
 * @property {string} url Image URL.
 * @property {boolean} [wrapX=false] Whether to wrap the world horizontally.
 */

/**
 * @classdesc
 * A layer source for displaying a single, static image.
 * @api
 */
class Static extends ImageSource {
  /**
   * @param {Options} options ImageStatic options.
   */
  constructor(options) {
    const crossOrigin =
      options.crossOrigin !== undefined ? options.crossOrigin : null;

    const /** @type {import("../Image.js").LoadFunction} */ imageLoadFunction =
        options.imageLoadFunction !== undefined
          ? options.imageLoadFunction
          : defaultImageLoadFunction;

    super({
      attributions: options.attributions,
      interpolate: options.interpolate,
      projection: options.projection,
      wrapX: options.wrapX,
    });

    /**
     * @private
     * @type {string}
     */
    this.url_ = options.url;

    /**
     * @private
     * @type {import("../extent.js").Extent}
     */
    this.imageExtent_ = options.imageExtent;

    /**
     * @private
     * @type {import("../Image.js").default|null}
     */
    this.image = null;

    this.image = new ImageWrapper(
      this.imageExtent_,
      undefined,
      1,
      createLoader({
        url: options.url,
        imageExtent: options.imageExtent,
        crossOrigin,
        referrerPolicy: options.referrerPolicy,
        load: (image, src) => {
          const wrapper = /** @type {import("../Image.js").default} */ (
            this.image
          );
          wrapper.setImage(image);
          imageLoadFunction(wrapper, src);
          return decode(image);
        },
      }),
    );

    /** @type {import("../Image.js").default} */
    const image = this.image;
    image.addEventListener(
      EventType.CHANGE,
      /** @type {import("../events.js").ListenerFunction} */ (
        this.handleImageChange.bind(this)
      ),
    );
  }

  /**
   * Returns the image extent
   * @return {import("../extent.js").Extent} image extent.
   * @api
   */
  getImageExtent() {
    return this.imageExtent_;
  }

  /**
   * @param {import("../proj/Projection.js").default} projection Projection.
   * @return {number} The x coordinate.
   * @override
   */
  getWrapCenterX(projection) {
    const sourceProjection = this.getProjection();
    const extent =
      sourceProjection && !equivalent(sourceProjection, projection)
        ? transformExtent(this.imageExtent_, sourceProjection, projection)
        : this.imageExtent_;
    return getCenter(extent)[0];
  }

  /**
   * @param {import("../extent.js").Extent} extent Extent.
   * @param {number} resolution Resolution.
   * @param {number} pixelRatio Pixel ratio.
   * @param {import("../proj/Projection.js").default} projection Projection.
   * @return {import("../Image.js").default|null} Single image.
   * @override
   */
  getImageInternal(extent, resolution, pixelRatio, projection) {
    const image = this.image;
    if (image && intersects(extent, image.getExtent())) {
      return image;
    }
    return null;
  }

  /**
   * Return the URL used for this image source.
   * @return {string} URL.
   * @api
   */
  getUrl() {
    return this.url_;
  }
}

export default Static;
