// 套餐目录 GET /api/catalog（server/routes/trip.ts）：套餐、可选城市、预置目的地。
// 页面打开后只请求一次，套餐页和填写页共用；失败时可以重试。
import { useCallback, useEffect, useState } from 'react';
import type { TripCityOption } from '../../../shared/trip-request';
import { api, errorMessage } from '../common';
import type { PackageType } from './view';

export interface CatalogPackage {
  id: PackageType;
  name: string;
  slogan: string;
  scenes: string[];
  includes: string[];
  optionalAddons?: string[];
  startingPrice: number;
  startingPriceNote?: string;
  aiServiceFee: number;
  aiCapabilities: { name: string; description: string }[];
}

export interface CatalogStation {
  id: string;
  name: string;
  city: string;
  kind: string;
}

export interface CatalogCity extends TripCityOption {
  city: string;
  isDestination: boolean;
  railStations: CatalogStation[];
  airports: CatalogStation[];
}

export interface CatalogDestination {
  id: string;
  city: string;
  summary: string;
  elderReasons: string[];
  featuredAttractions: { id: string; name: string }[];
}

export interface Catalog {
  packages: CatalogPackage[];
  cities: CatalogCity[];
  destinations: CatalogDestination[];
}

/** 可选的出发地：有高铁站或机场的城市 */
export function originCities(catalog: Catalog): CatalogCity[] {
  return catalog.cities.filter((c) => c.railStations.length + c.airports.length > 0);
}

/** 可选的目的地：预置目的地城市 */
export function destinationCities(catalog: Catalog): CatalogCity[] {
  return catalog.cities.filter((c) => c.isDestination);
}

let pending: Promise<Catalog> | undefined;

/** 读取套餐目录（同一页面只请求一次；失败后下次调用重新请求） */
export function fetchCatalog(): Promise<Catalog> {
  if (!pending) {
    pending = api.get<Catalog & { ok?: boolean }>('/api/catalog').then(
      (r) => ({ packages: r.packages ?? [], cities: r.cities ?? [], destinations: r.destinations ?? [] }),
      (err: unknown) => {
        pending = undefined;
        throw err;
      },
    );
  }
  return pending;
}

export interface CatalogHook {
  catalog?: Catalog;
  error?: string;
  reload: () => void;
}

export function useCatalog(): CatalogHook {
  const [catalog, setCatalog] = useState<Catalog | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let alive = true;
    fetchCatalog().then(
      (c) => {
        if (!alive) return;
        setCatalog(c);
        setError(undefined);
      },
      (err: unknown) => {
        if (alive) setError(errorMessage(err));
      },
    );
    return () => {
      alive = false;
    };
  }, [attempt]);
  const reload = useCallback(() => {
    setError(undefined);
    setAttempt((n) => n + 1);
  }, []);
  return { ...(catalog ? { catalog } : {}), ...(error !== undefined ? { error } : {}), reload };
}
