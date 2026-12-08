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
