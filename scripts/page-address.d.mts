export declare const TECHNICAL_HTML_PATHS: ReadonlyArray<string>;
export declare function isTechnicalHtmlPath(relPath: string): boolean;
export declare function isValidRouteSegment(segment: unknown): boolean;
export declare function routeKey(route: string, label?: string): string;
export declare function artifactForRoute(route: string, label?: string): string;
export declare function parseArtifact(relPath: string, label?: string): {
  path: string;
  route: string;
  key: string;
  kind: 'technical' | 'directory' | 'category-index' | 'city-index' | 'capital-index' | 'detail' | 'category' | 'city' | 'capital' | 'page';
};
