import L from 'leaflet';

/**
 * Leaflet SVG path safety patch - moved out of main.jsx (owner request Dec 8 2026:
 * "help the initial app load be a little bit quicker").
 *
 * Leaflet's Path._clipPoints calls this._map.getPixelWorldBounds(), which can return
 * undefined during react-leaflet's initial addLayer -> onAdd cycle before the map has
 * completed its first render. The patch has to be in place before ANY component mounts
 * or adds a layer, so every module that mounts a MapContainer imports this file. Being
 * an ES module it runs exactly once, on first import.
 *
 * WHY IT MOVED: main.jsx used to import 'leaflet' at the top just to apply this, which
 * dragged the entire map library into the entry bundle that every user must download
 * before anything paints. Imported from the map modules instead, Leaflet now lives in
 * the lazy map chunk, where it is only fetched when a map is actually rendered.
 */
(function patchLeafletSvgPaths() {
  if (!L?.Path?.prototype) return;

  const origClipPoints = L.Path.prototype._clipPoints;
  L.Path.prototype._clipPoints = function () {
    try {
      if (!this._map) return;
      const bounds = this._map.getPixelWorldBounds && this._map.getPixelWorldBounds();
      if (!bounds || bounds.min == null) {
        this._parts = this._rings ? this._rings.slice() : [];
        return;
      }
      return origClipPoints.call(this);
    } catch (e) {
      this._parts = this._rings ? this._rings.slice() : [];
    }
  };

  /**
   * MAP MOUSEDOWN GUARD (owner report Dec 19 2026, "the fix for the phones error").
   * Sharuk's Android APK (device 39f5af47) logged this twice, uncaught:
   *   TypeError: Cannot read properties of null (reading 'tabIndex')
   *     at Ee   (vendor-leaflet:4:22564)      <- DomUtil.preventOutline
   *     at Map._handleDOMEvent (vendor-leaflet:4:42952)
   *     at HTMLDivElement.s (vendor-leaflet:4:24188)
   *
   * Leaflet's Map._handleDOMEvent runs preventOutline(e.target) on every
   * mousedown, and preventOutline walks UP from the target while
   * `el.tabIndex === -1`. In a connected tree that walk stops at `document`
   * (tabIndex undefined), so the `el.style` test underneath is safe. On a target
   * that has ALREADY been removed from the DOM the walk runs off the top of the
   * detached tree instead - every plain div is tabIndex -1, then parentNode is
   * null - and it reads null.tabIndex. That is exactly our case: a tap on a map
   * marker or stop card re-renders and collapses the expanded card (owner rule),
   * so React detaches the tapped node while the same mousedown is still bubbling
   * to the map container's listener.
   *
   * Skipping the handler for a detached target loses nothing - suppressing the
   * focus outline on a node that is already gone is meaningless - and it keeps
   * the error out of the global boundary, where it swallowed the tap and showed
   * up in the hourly digest. Attached targets behave exactly as before.
   */
  if (L?.Map?.prototype?._handleDOMEvent && !L.Map.prototype._detachedTargetGuard) {
    const origHandleDomEvent = L.Map.prototype._handleDOMEvent;
    L.Map.prototype._handleDOMEvent = function (e) {
      const target = e?.target || e?.srcElement;
      const detached = !target || target.nodeType !== 1 || target.isConnected === false;
      if (e?.type === 'mousedown' && detached) return;
      return origHandleDomEvent.call(this, e);
    };
    L.Map.prototype._detachedTargetGuard = true;
  }

  const origOnRemove = L.Path.prototype.onRemove;
  L.Path.prototype.onRemove = function (map) {
    try {
      if (this._renderer && this._renderer._removePath) {
        return origOnRemove.call(this, map);
      }
    } catch (e) {
      // Renderer not yet initialized - ignore, layer will be GC'd
    }
  };
}());

export default L;
