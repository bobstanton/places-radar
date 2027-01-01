import { executeRateLimited, ProviderRateLimitTracker } from "places-shared/services";
import { travelMatrixOverlay } from "places-shared/services";
import { shape, arrayOf, optional, isFiniteNumber } from "places-shared/utils";
import type * as GeoJSON from "geojson";
import { type IPlaceExtensionSettings } from "places-shared/settings";
import { type ISnapService, type SnapRequest, type SnapResult, toSnappedPoint, toMatchedGeometry, shouldSendTimestamps, responseJson, isRouteLine, type RouteLegMetricInput, type DirectionsOverlayRequest, type IsochroneOverlayRequest, type RouteOverlayCapabilities, type RouteOverlayService, type RouteHttpClient, loggedRouteHttpClient, formatProviderApiError, appendDirectionsRouteFeatures, buildDirectionsRouteFeature, assertProviderApiKey, buildRouteLegMetrics, describeProviderThrownError, formatRouteWaypointName, mapTravelMode } from "places-shared/services";

const limits = new ProviderRateLimitTracker(0, "radar");

type RadarMode = "car" | "foot" | "bike";

const RADAR_MODES: { walk: RadarMode; bike: RadarMode; drive: RadarMode } = { walk: "foot", bike: "bike", drive: "car" };

interface RadarRoute {
  geometry?: GeoJSON.LineString;
  legs?: Array<{ distance?: { value?: number }; duration?: { value?: number } }>;
}

const metric = optional(shape({ value: optional(isFiniteNumber) }));
const validRoute = shape({
  geometry: optional(isRouteLine),
  legs: optional(arrayOf(shape({ distance: metric, duration: metric }))),
});

const optimizedRoute = shape({ route: shape({ legs: arrayOf(shape({
  startIndex: isFiniteNumber, endIndex: isFiniteNumber, geometry: isRouteLine, distance: metric, duration: metric,
})) }) });
const match = shape({
  matchedPath: arrayOf(shape({ originalIndex: isFiniteNumber, latitude: isFiniteNumber, longitude: isFiniteNumber })),
  geometry: optional(isRouteLine),
});

export class RadarRouteOverlayService implements RouteOverlayService, ISnapService {
  constructor(private extensionSettings: IPlaceExtensionSettings, http: RouteHttpClient = loggedRouteHttpClient) {
    this.http = request => executeRateLimited(limits, new URL(request.url).pathname.split("/").pop() ?? "route", () => http(request));
  }

  private readonly http: RouteHttpClient;

  getProviderName(): string {
    return "radar";
  }

  getCapabilities(): RouteOverlayCapabilities {
    return {
      supportsIsochrones: false,
      matrix: true, routeOptimization: true,
      distanceIsochrones: false,
      polygonIsochrones: false,
    };
  }

  getMaxPointCount() { return 100; }

  getOptionSupport() { return { timestamps: true }; }

  async snapPoints(request: SnapRequest): Promise<SnapResult> {
    if (request.points.length > this.getMaxPointCount()) throw new Error('Radar accepts up to 100 points per match.');
    const timed = shouldSendTimestamps(request);
    const response = await this.http({
      url: 'https://api.radar.io/v1/route/match', method: 'POST',
      headers: { Authorization: this.extensionSettings.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: RADAR_MODES[request.mode], geometry: 'linestring',
        path: request.points.map(point => ({
          coordinates: `${point.latitude},${point.longitude}`,
          ...(timed && point.time ? { createdAt: point.time.toISOString() } : {}),
        })),
      }),
    });

    if (response.status === 402) throw new Error('Route matching requires Radar Enterprise.');
    if (response.status >= 400) throw new Error(formatProviderApiError({ provider: 'Radar', operation: 'map matching', status: response.status, json: response.json, text: response.text }));
    const data = responseJson(response, match);
    const byIndex = new Map(data.matchedPath.map(point => [point.originalIndex, [point.longitude, point.latitude]]));

    return { points: request.points.map((point, i) => toSnappedPoint(byIndex.get(i), point)), geometry: toMatchedGeometry(data.geometry?.coordinates) };
  }

  async getDirectionsOverlay(request: DirectionsOverlayRequest): Promise<GeoJSON.FeatureCollection> {
    assertProviderApiKey(this.extensionSettings.apiKey, "Radar");
    if (request.matrix) return travelMatrixOverlay(request, async points => {
      const [origins, ...targets] = points.map(point => `${point.latitude},${point.longitude}`);
      const params = new URLSearchParams({ origins, destinations: targets.join("|"), mode: mapTravelMode(request.mode, RADAR_MODES), units: "metric" });
      const response = await this.http({ url: `https://api.radar.io/v1/route/matrix?${params.toString()}`, headers: { Authorization: this.extensionSettings.apiKey } });
      if (response.status >= 400) throw new Error(formatProviderApiError({ provider: "Radar", operation: "matrix", status: response.status, json: response.json, text: response.text }));
      const row = responseJson(response, shape({ matrix: arrayOf(arrayOf(shape({ duration: metric, distance: metric }))) })).matrix[0];
      return { durations: [row.map(cell => cell.duration?.value !== undefined ? cell.duration.value * 60 : null)], distances: [row.map(cell => cell.distance?.value ?? null)] };
    });
    if (request.optimize && request.routes.some(route => route.length > 10)) {
      throw new Error('Radar optimizes up to 10 stops.');
    }

    const features: GeoJSON.Feature[] = [];
    const mode = mapTravelMode(request.mode, RADAR_MODES);

    for (let index = 0; index < request.routes.length; index++) {
      let route = request.routes[index];

      if (route.length < 2) continue;

      const coordinates: number[][] = [];
      let distanceMeters = 0;
      let durationSeconds = 0;
      const legMetrics: RouteLegMetricInput[] = [];

      for (let start = 0; start < route.length - 1; start += 24) {
        const stops = route.slice(start, start + 25);
        const params = new URLSearchParams({
          locations: stops.map(stop => `${stop.latitude},${stop.longitude}`).join('|'),
          mode, units: 'metric', geometry: 'linestring',
        });
        let batchRoute: RadarRoute | undefined;

        try {
          const response = await this.http({
            url: `https://api.radar.io/v1/route/${request.optimize ? 'optimize' : 'directions'}?${String(params)}`,
            headers: { Authorization: this.extensionSettings.apiKey },
          });

          if (response.status === 402 && request.optimize) throw new Error('Route optimization requires Radar Enterprise.');
          if (response.status >= 400) {
            throw new Error(formatProviderApiError({
              provider: 'Radar', operation: 'directions', status: response.status,
              json: response.json, text: response.text,
            }));
          }

          if (request.optimize) {
            const { legs } = responseJson(response, optimizedRoute).route;
            const order = [0, ...legs.map(leg => leg.endIndex)];

            if (order.length !== stops.length || new Set(order).size !== stops.length || order.some(i => !stops[i]) ||
              legs.some((leg, i) => leg.startIndex !== order[i] || leg.geometry.coordinates.length < 2)) {
              throw new Error('Radar returned an invalid optimized route.');
            }
            route = order.map(i => stops[i]);
            batchRoute = { legs, geometry: { type: 'LineString', coordinates: legs.flatMap((leg, i) => leg.geometry.coordinates.slice(i ? 1 : 0)) } };
          } else {
            batchRoute = responseJson(response, shape({ routes: optional(arrayOf(validRoute)) }))?.routes?.[0];
          }
        } catch (error) {
          throw new Error(await describeProviderThrownError({ provider: "Radar", operation: "directions", requestSummary: `${stops.length} stops, ${request.mode}`, error }), { cause: error });
        }

        const geometry = batchRoute?.geometry;
        const legs = batchRoute?.legs;

        if (geometry?.type !== 'LineString' || !Array.isArray(geometry.coordinates) || geometry.coordinates.length < 2
          || !Array.isArray(legs) || legs.length !== stops.length - 1) {
          throw new Error(`Radar returned an incomplete ${request.mode} route between ${formatRouteWaypointName(stops[0])} and ${formatRouteWaypointName(stops[stops.length - 1])}`);
        }

        const last = coordinates[coordinates.length - 1];
        const first = geometry.coordinates[0];
        const overlap = last && last[0] === first[0] && last[1] === first[1] ? 1 : 0;

        for (const position of geometry.coordinates.slice(overlap)) coordinates.push(position);

        for (const leg of legs) {
          const distance = leg.distance?.value;
          const duration = leg.duration?.value;

          if (typeof distance !== 'number' || !Number.isFinite(distance) || distance < 0
            || typeof duration !== 'number' || !Number.isFinite(duration) || duration < 0) {
            throw new Error('Radar returned invalid route leg metrics');
          }

          distanceMeters += distance;
          durationSeconds += duration * 60;
          legMetrics.push({ distanceMeters: distance, durationSeconds: duration * 60 });
        }
      }

      if (coordinates.length === 0) continue;

      const routeFeature = buildDirectionsRouteFeature({
        request, provider: 'radar', routeIndex: index, route, optimized: Boolean(request.optimize),
        geometry: { type: 'LineString', coordinates }, distanceMeters, durationSeconds,
        legs: buildRouteLegMetrics(route, legMetrics, request.units),
      });

      await appendDirectionsRouteFeatures(features, routeFeature, request);
    }

    return { type: "FeatureCollection", features };
  }

  async getIsochroneOverlay(_request: IsochroneOverlayRequest): Promise<GeoJSON.FeatureCollection> {
    throw new Error("Radar does not offer an isochrone API");
  }
}
