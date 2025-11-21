/**
 * Antimeridian Splitting Algorithm
 */

import * as turf from "@turf/turf";
import {
  Feature,
  FeatureCollection,
  Geometry,
  Position,
  Polygon,
  MultiPolygon,
  LineString,
  MultiLineString,
} from "geojson";

type XY = [number, number];
type XYZ = [number, number, number];

export interface FixOptions {
  forceNorthPole?: boolean;
  forceSouthPole?: boolean;
  fixWinding?: boolean;
  greatCircle?: boolean;
  reverse?: boolean;
}

const R2D = 180 / Math.PI;
const D2R = Math.PI / 180;

function toCartesian(point: XY): XYZ {
  const [lon, lat] = point.map((d) => d * D2R);
  return [Math.cos(lon) * Math.cos(lat), Math.sin(lon) * Math.cos(lat), Math.sin(lat)];
}

function crossProduct(a: XYZ, b: XYZ): XYZ {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function normalizeVector(v: XYZ): XYZ {
  const norm = Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]);
  return [v[0] / norm, v[1] / norm, v[2] / norm];
}

// Main entry points

export function fixGeoJson(
  geojson: Feature | FeatureCollection | Geometry,
  options: FixOptions = {}
): Feature | FeatureCollection | Geometry {
  const opts = {
    forceNorthPole: false,
    forceSouthPole: false,
    fixWinding: true,
    greatCircle: true,
    reverse: false,
    ...options,
  };

  if (geojson.type === "Feature") {
    if (!geojson.geometry) throw new Error("No geometry in Feature");
    return {
      ...geojson,
      geometry: fixShape(geojson.geometry, opts),
    };
  } else if (geojson.type === "FeatureCollection") {
    return {
      ...geojson,
      features: geojson.features.map((f) => fixGeoJson(f, opts) as Feature),
    };
  } else {
    return fixShape(geojson, opts);
  }
}

export function segmentGeoJson(
  geojson: Feature | FeatureCollection | Geometry,
  greatCircle: boolean = true
): MultiLineString {
  if (geojson.type === "Feature") {
    if (!geojson.geometry) throw new Error("No geometry in Feature");
    return {
      type: "MultiLineString",
      coordinates: segmentShape(geojson.geometry, greatCircle),
    };
  } else if (geojson.type === "FeatureCollection") {
    const segments: Position[][] = [];
    for (const feature of geojson.features) {
      if (feature.geometry) {
        segments.push(...segmentShape(feature.geometry, greatCircle));
      }
    }
    return {
      type: "MultiLineString",
      coordinates: segments,
    };
  } else {
    return {
      type: "MultiLineString",
      coordinates: segmentShape(geojson, greatCircle),
    };
  }
}

function fixShape(geom: Geometry, options: FixOptions): Geometry {
  // Handle coordinate reversal if requested
  let workingGeom = geom;
  if (options.reverse) {
    // Use turf to essentially clone and reverse coordinates safely
    // Note: turf usually doesn't have a direct "reverse coords" for all types easily accessible,
    // but simple array reversal works for LineStrings/Polygons in most cases.
    if (workingGeom.type === "LineString") {
      workingGeom = { ...workingGeom, coordinates: [...workingGeom.coordinates].reverse() };
    } else if (workingGeom.type === "Polygon") {
      workingGeom = { ...workingGeom, coordinates: workingGeom.coordinates.map((r) => [...r].reverse()) };
    }
  }

  switch (workingGeom.type) {
    case "Polygon":
      return fixPolygon(workingGeom, options);
    case "MultiPolygon":
      return fixMultiPolygon(workingGeom, options);
    case "LineString":
      return fixLineString(workingGeom, options.greatCircle ?? true);
    case "MultiLineString":
      return fixMultiLineString(workingGeom, options.greatCircle ?? true);
    default:
      throw new Error(`Unsupported geometry type: ${workingGeom.type}`);
  }
}

function fixMultiPolygon(multiPoly: MultiPolygon, options: FixOptions): MultiPolygon {
  const polygons: Polygon[] = [];
  for (const coords of multiPoly.coordinates) {
    const poly: Polygon = { type: "Polygon", coordinates: coords };
    polygons.push(...fixPolygonToList(poly, options));
  }
  return {
    type: "MultiPolygon",
    coordinates: polygons.map((p) => p.coordinates),
  };
}

function fixPolygon(polygon: Polygon, options: FixOptions): Polygon | MultiPolygon {
  let { forceNorthPole = false, forceSouthPole = false, fixWinding = true, greatCircle = true } = options;

  if (forceNorthPole || forceSouthPole) {
    fixWinding = false;
  }

  const polygons = fixPolygonToList(polygon, {
    forceNorthPole,
    forceSouthPole,
    fixWinding,
    greatCircle,
  });

  if (polygons.length === 1) {
    const p = polygons[0];
    // Use turf to check winding.
    // turf.booleanClockwise returns TRUE for Clockwise.
    // GeoJSON Polygon Exterior should be CCW.
    const isCW = turf.booleanClockwise(p.coordinates[0]);

    if (!isCW) {
      return p;
    } else {
      // If it is CW, it implies it wraps the world the "wrong way" (or is just wound wrong).
      // The Python algorithm wraps the world in this case.
      return {
        type: "Polygon",
        coordinates: [
          [
            [-180, 90],
            [-180, -90],
            [180, -90],
            [180, 90],
            [-180, 90],
          ],
          ...p.coordinates,
        ],
      };
    }
  } else {
    return {
      type: "MultiPolygon",
      coordinates: polygons.map((p) => p.coordinates),
    };
  }
}

/**
 * Splitting a Polygon
 */
function fixPolygonToList(polygon: Polygon, options: FixOptions): Polygon[] {
  const { forceNorthPole = false, forceSouthPole = false, fixWinding = true, greatCircle = true } = options;

  const exterior = normalize(polygon.coordinates[0] as XY[]);
  let segments = segment(exterior, greatCircle ?? true);

  // Case 1: No crossing
  if (segments.length === 0) {
    const polyObj = turf.polygon([exterior, ...polygon.coordinates.slice(1)]);

    // Check winding
    const exteriorIsCW = turf.booleanClockwise(polyObj.geometry.coordinates[0]);

    // Check interiors (holes should be CW)
    const holesAreWrong = polyObj.geometry.coordinates.slice(1).some((ring) => !turf.booleanClockwise(ring));

    if (fixWinding && (exteriorIsCW || holesAreWrong)) {
      const rewinded = turf.rewind(polyObj) as Feature<Polygon>;
      return [rewinded.geometry];
    }
    return [polyObj.geometry as Polygon];
  }

  // Case 2: crossing occurred
  const interiors: Position[][] = [];
  for (let i = 1; i < polygon.coordinates.length; i++) {
    const interior = polygon.coordinates[i] as XY[];
    const interiorSegments = segment(interior, greatCircle ?? true);

    if (interiorSegments.length > 0) {
      // Hole crosses the line
      if (fixWinding) {
        const unwrapped = interior.map(([x, y]) => [((x % 360) + 360) % 360, y] as Position);

        // If hole unwrapped is CCW, reverse it
        if (!turf.booleanClockwise(unwrapped)) {
          console.warn("FixWindingWarning: Reversing interior ring.");
          interior.reverse();
          segments.push(...segment(interior, greatCircle ?? true));
        } else {
          segments.push(...interiorSegments);
        }
      } else {
        segments.push(...interiorSegments);
      }
    } else {
      interiors.push(interior);
    }
  }

  segments = extendOverPoles(segments, {
    forceNorthPole,
    forceSouthPole,
    fixWinding,
  });

  const builtPolygons = buildPolygons(segments);

  // Case 3: Assign non-split holes to the correct new polygon
  if (interiors.length > 0 && builtPolygons.length > 0) {
    const finalPolygons: Polygon[] = [];
    // Convert built polygons to turf features for containment checks
    const turfPolys = builtPolygons.map((p) => turf.polygon(p.coordinates));

    for (const turfPoly of turfPolys) {
      const myHoles: Position[][] = [];
      for (const hole of interiors) {
        // Check if the first point of the hole is inside the polygon
        const pt = turf.point(hole[0]);
        if (turf.booleanContains(turfPoly, pt)) {
          myHoles.push(hole);
        }
      }
      // Add holes to this polygon
      turfPoly.geometry.coordinates.push(...myHoles);
      finalPolygons.push(turfPoly.geometry as Polygon);
    }
    return finalPolygons;
  }

  return builtPolygons;
}

function fixLineString(lineString: LineString, greatCircle: boolean): LineString | MultiLineString {
  const segments = segment(lineString.coordinates as XY[], greatCircle);
  if (segments.length === 0) {
    return lineString;
  }
  return {
    type: "MultiLineString",
    coordinates: segments,
  };
}

function fixMultiLineString(multiLine: MultiLineString, greatCircle: boolean): MultiLineString {
  const lineStrings: Position[][] = [];
  for (const lineCoords of multiLine.coordinates) {
    const fixed = fixLineString({ type: "LineString", coordinates: lineCoords }, greatCircle);
    if (fixed.type === "LineString") {
      lineStrings.push(fixed.coordinates);
    } else {
      lineStrings.push(...fixed.coordinates);
    }
  }
  return {
    type: "MultiLineString",
    coordinates: lineStrings,
  };
}

function segmentShape(geom: Geometry, greatCircle: boolean): Position[][] {
  if (geom.type === "Polygon") {
    return segmentPolygon(geom, greatCircle);
  } else if (geom.type === "MultiPolygon") {
    let segments: Position[][] = [];
    for (const coords of geom.coordinates) {
      segments = segments.concat(segmentPolygon({ type: "Polygon", coordinates: coords }, greatCircle));
    }
    return segments;
  } else if (geom.type === "LineString") {
    return segment(geom.coordinates as XY[], greatCircle);
  } else if (geom.type === "MultiLineString") {
    let segments: Position[][] = [];
    for (const line of geom.coordinates) {
      segments = segments.concat(segment(line as XY[], greatCircle));
    }
    return segments;
  } else {
    throw new Error(`Unsupported geom_type: ${geom.type}`);
  }
}

function segmentPolygon(polygon: Polygon, greatCircle: boolean): Position[][] {
  let segments = segment(polygon.coordinates[0] as XY[], greatCircle);
  if (segments.length === 0) {
    segments = [polygon.coordinates[0] as XY[]];
  }
  for (let i = 1; i < polygon.coordinates.length; i++) {
    const interiorSegments = segment(polygon.coordinates[i] as XY[], greatCircle);
    if (interiorSegments.length > 0) {
      segments.push(...interiorSegments);
    } else {
      segments.push(polygon.coordinates[i] as XY[]);
    }
  }
  return segments;
}

function normalize(coords: XY[]): XY[] {
  const original = [...coords];
  let allOnAntimeridian = true;
  const newCoords = [...coords];

  for (let i = 0; i < coords.length; i++) {
    const point = coords[i];
    const [lon, lat] = point;

    if (Math.abs(lon - 180) < 1e-9) {
      const prev = newCoords[(i - 1 + coords.length) % coords.length];
      if (Math.abs(lat) !== 90 && Math.abs(prev[0] - -180) < 1e-9) {
        newCoords[i] = [-180, lat];
      } else {
        newCoords[i] = [180, lat];
      }
    } else if (Math.abs(lon - -180) < 1e-9) {
      const prev = newCoords[(i - 1 + coords.length) % coords.length];
      if (Math.abs(lat) !== 90 && Math.abs(prev[0] - 180) < 1e-9) {
        newCoords[i] = [180, lat];
      } else {
        newCoords[i] = [-180, lat];
      }
    } else {
      newCoords[i] = [((((lon + 180) % 360) + 360) % 360) - 180, lat];
      allOnAntimeridian = false;
    }
  }
  return allOnAntimeridian ? original : newCoords;
}

function segment(coords: XY[], greatCircle: boolean): XY[][] {
  let currentSegment: XY[] = [];
  const segments: XY[][] = [];

  for (let i = 0; i < coords.length - 1; i++) {
    const start = coords[i];
    const end = coords[i + 1];
    currentSegment.push(start);

    const diff = end[0] - start[0];

    if (diff > 180 && diff !== 360) {
      // Left crossing (e.g. 179 to -179)
      const lat = crossingLatitude(start, end, greatCircle);
      currentSegment.push([-180, lat]);
      segments.push(currentSegment);
      currentSegment = [[180, lat]];
    } else if (start[0] - end[0] > 180 && start[0] - end[0] !== 360) {
      // Right crossing (e.g. -179 to 179)
      const lat = crossingLatitude(end, start, greatCircle);
      currentSegment.push([180, lat]);
      segments.push(currentSegment);
      currentSegment = [[-180, lat]];
    }
  }

  if (segments.length === 0) return [];

  // Handle the last point and joining
  if (
    segments.length > 0 &&
    coords[coords.length - 1][0] === segments[0][0][0] &&
    coords[coords.length - 1][1] === segments[0][0][1]
  ) {
    segments[0] = currentSegment.concat(segments[0]);
  } else {
    currentSegment.push(coords[coords.length - 1]);
    segments.push(currentSegment);
  }

  return segments;
}

function crossingLatitude(start: XY, end: XY, greatCircle: boolean): number {
  if (Math.abs(start[0]) === 180) return start[1];
  if (Math.abs(end[0]) === 180) return end[1];
  return greatCircle ? crossingLatitudeGreatCircle(start, end) : crossingLatitudeFlat(start, end);
}

function crossingLatitudeGreatCircle(start: XY, end: XY): number {
  const p1 = toCartesian(start);
  const p2 = toCartesian(end);
  const n1 = crossProduct(p1, p2);
  const n2: XYZ = [0, -1, 0];
  let intersection = crossProduct(n1, n2);
  intersection = normalizeVector(intersection);
  const lat = Math.asin(intersection[2]) * R2D;
  return Number(lat.toFixed(7));
}

function crossingLatitudeFlat(start: XY, end: XY): number {
  const latDelta = end[1] - start[1];
  if (end[0] > 0) {
    return Number((start[1] + ((180.0 - start[0]) * latDelta) / (end[0] + 360.0 - start[0])).toFixed(7));
  } else {
    return Number((start[1] + ((start[0] + 180.0) * latDelta) / (start[0] + 360.0 - end[0])).toFixed(7));
  }
}

interface IndexAndLat {
  index: number;
  latitude: number;
}

function extendOverPoles(
  segments: XY[][],
  options: { forceNorthPole: boolean; forceSouthPole: boolean; fixWinding: boolean }
): XY[][] {
  const { forceNorthPole, forceSouthPole, fixWinding } = options;
  let leftStart: IndexAndLat | null = null;
  let rightStart: IndexAndLat | null = null;
  let leftEnd: IndexAndLat | null = null;
  let rightEnd: IndexAndLat | null = null;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const start = seg[0];
    const end = seg[seg.length - 1];

    if (start[0] === -180 && (leftStart === null || start[1] < leftStart.latitude)) {
      leftStart = { index: i, latitude: start[1] };
    }
    if (start[0] === 180 && (rightStart === null || start[1] > rightStart.latitude)) {
      rightStart = { index: i, latitude: start[1] };
    }
    if (end[0] === -180 && (leftEnd === null || end[1] < leftEnd.latitude)) {
      leftEnd = { index: i, latitude: end[1] };
    }
    if (end[0] === 180 && (rightEnd === null || end[1] > rightEnd.latitude)) {
      rightEnd = { index: i, latitude: end[1] };
    }
  }

  let isOverNorth = false;
  let isOverSouth = false;
  const originalSegments = structuredClone(segments);

  if (leftEnd) {
    if (forceNorthPole && !forceSouthPole && !rightEnd && (!leftStart || leftEnd.latitude > leftStart.latitude)) {
      isOverNorth = true;
      segments[leftEnd.index].push([-180, 90], [180, 90]);
      segments[leftEnd.index].reverse();
    } else if (forceSouthPole || !leftStart || leftEnd.latitude < leftStart.latitude) {
      isOverSouth = true;
      segments[leftEnd.index].push([-180, -90], [180, -90]);
    }
  }

  if (rightEnd) {
    if (forceSouthPole && !forceNorthPole && (!rightStart || rightEnd.latitude < rightStart.latitude)) {
      isOverSouth = true;
      segments[rightEnd.index].push([180, -90], [-180, -90]);
      segments[rightEnd.index].reverse();
    } else if (forceNorthPole || !rightStart || rightEnd.latitude > rightStart.latitude) {
      isOverNorth = true;
      segments[rightEnd.index].push([180, 90], [-180, 90]);
    }
  }

  if (fixWinding && isOverNorth && isOverSouth) {
    console.warn("FixWindingWarning: Reversing all segments.");
    originalSegments.forEach((s) => s.reverse());
    return originalSegments;
  }

  return segments;
}

function buildPolygons(segments: XY[][]): Polygon[] {
  if (segments.length === 0) return [];

  let segment = segments.pop()!;
  const isRight = segment[segment.length - 1][0] === 180;

  const candidates: { index: number; latitude: number }[] = [];

  for (let i = 0; i < segments.length; i++) {
    const s = segments[i];
    if (s[0][0] === segment[segment.length - 1][0]) {
      if (
        (isRight &&
          s[0][1] > segment[segment.length - 1][1] &&
          (!isSelfClosing(s) || s[s.length - 1][1] < segment[0][1])) ||
        (!isRight &&
          s[0][1] < segment[segment.length - 1][1] &&
          (!isSelfClosing(s) || s[s.length - 1][1] > segment[0][1]))
      ) {
        candidates.push({ index: i, latitude: s[0][1] });
      }
    }
  }

  candidates.sort((a, b) => (isRight ? b.latitude - a.latitude : a.latitude - b.latitude));

  if (candidates.length > 0) {
    const index = candidates[0].index;
    const nextSeg = segments.splice(index, 1)[0];
    segment = segment.concat(nextSeg);
    segments.push(segment);
    return buildPolygons(segments);
  } else {
    const polygons = buildPolygons(segments);
    const allSame = segment.every((p) => p[0] === segment[0][0] && p[1] === segment[0][1]);
    if (!allSame) {
      polygons.push({ type: "Polygon", coordinates: [segment] });
    }
    return polygons;
  }
}

function isSelfClosing(segment: XY[]): boolean {
  const isRight = segment[segment.length - 1][0] === 180;
  return (
    segment[0][0] === segment[segment.length - 1][0] &&
    ((isRight && segment[0][1] > segment[segment.length - 1][1]) ||
      (!isRight && segment[0][1] < segment[segment.length - 1][1]))
  );
}

// Note: We do NOT use turf.bbox here because we need to support
// "Antimeridian spanning" bounding boxes (where minX > maxX)
// per GeoJSON RFC 7946 Section 5.2. turf usually normalizes this away.

export function bbox(
  shape: Feature | Geometry,
  forceOverAntimeridian: boolean = false
): [number, number, number, number] {
  const geom = shape.type === "Feature" ? shape.geometry : shape;
  if (!geom) throw new Error("Invalid geometry");

  if (geom.type === "Polygon") {
    return calculateBounds(geom.coordinates);
  } else if (geom.type === "MultiPolygon") {
    let crossesAntimeridian = false;
    const xmins: number[] = [];
    let ymin = 90;
    const xmaxs: number[] = [];
    let ymax = -90;

    for (const polyCoords of geom.coordinates) {
      const b = calculateBounds(polyCoords);
      xmins.push(b[0]);
      if (b[1] < ymin) ymin = b[1];
      xmaxs.push(b[2]);
      if (b[3] > ymax) ymax = b[3];

      // Check if polygon touches the antimeridian on both sides
      // (naive check based on bounds is not enough, need isCoincident)
      if (isCoincidentToAntimeridian(polyCoords[0] as XY[]) && !(b[0] === -180 && b[2] === 180)) {
        crossesAntimeridian = true;
      }
    }

    if (crossesAntimeridian || forceOverAntimeridian) {
      return [Math.max(...xmins), ymin, Math.min(...xmaxs), ymax];
    } else {
      return [Math.min(...xmins), ymin, Math.max(...xmaxs), ymax];
    }
  } else {
    throw new Error(`Unsupported geom_type for bbox: ${geom.type}`);
  }
}

function calculateBounds(rings: Position[][]): [number, number, number, number] {
  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity;
  for (const ring of rings) {
    for (const p of ring) {
      if (p[0] < minX) minX = p[0];
      if (p[1] < minY) minY = p[1];
      if (p[0] > maxX) maxX = p[0];
      if (p[1] > maxY) maxY = p[1];
    }
  }
  return [minX, minY, maxX, maxY];
}

function isCoincidentToAntimeridian(ring: XY[]): boolean {
  for (let i = 0; i < ring.length - 1; i++) {
    const start = ring[i];
    const end = ring[i + 1];
    if (Math.abs(start[0]) === 180 && start[0] === end[0]) {
      return true;
    }
  }
  return false;
}

/**
 * Calculates the centroid for a polygon or multipolygon.
 * Handles the antimeridian by calculating the centroid from an identical
 * multi-polygon with coordinates in [0, 360).
 */
export function centroid(shape: Feature | Geometry): Position {
  const geom = shape.type === "Feature" ? shape.geometry : shape;
  if (!geom) throw new Error("Invalid geometry");

  // Helper: simple centroid for a single polygon (planar average)
  // We use turf.centroid logic here but stripped down for the specific shifting logic
  if (geom.type === "Polygon") {
    return turf.centroid(geom).geometry.coordinates;
  } else if (geom.type === "MultiPolygon") {
    // Logic ported from Python:
    // Shift any negative longitudes by +360 to make the shape contiguous
    // in the 0-360 range, calculate centroid, then shift back.
    const shiftedCoords = geom.coordinates.map((polyCoords) => {
      // Check if any point in the exterior ring is negative
      const hasNegative = polyCoords[0].some((p) => p[0] < 0);

      if (hasNegative) {
        // Shift entire polygon (exterior + interiors) by +360 longitude
        return polyCoords.map((ring) => ring.map(([x, y]) => [x + 360, y] as Position));
      } else {
        return polyCoords;
      }
    });

    const shiftedPoly: MultiPolygon = {
      type: "MultiPolygon",
      coordinates: shiftedCoords,
    };

    // Use turf to calculate centroid of the contiguous (shifted) shape
    const center = turf.centroid(shiftedPoly).geometry.coordinates;

    // Normalize back to -180 to 180
    let [x, y] = center;
    if (x > 180) {
      x -= 360;
    }
    return [x, y];
  } else {
    // Fallback for other types (Point, LineString) - standard turf is fine
    return turf.centroid(geom as any).geometry.coordinates;
  }
}
