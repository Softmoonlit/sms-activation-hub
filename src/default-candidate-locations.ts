import { Database, type DefaultCandidateLocation } from './database.js';
import { MAX_CANDIDATE_POSITION_COUNT, MIN_CANDIDATE_POSITION_COUNT } from './candidate-position.js';
import { budgetStockAtPrice, type HeroSms, type HeroSmsCountry, type HeroSmsOffer, HeroSmsResponseError } from './herosms.js';

export interface CandidateLocation {
  id: number;
  name: string;
  defaultPrice?: number;
  budgetStock?: number;
}

export interface ConfiguredCandidateLocation {
  position: number;
  countryId: number;
  countryName?: string;
}

export interface CandidateLocationSettings {
  balance?: number;
  configuredCountryIds: number[];
  configuredLocations: ConfiguredCandidateLocation[];
  locations: CandidateLocation[];
  configurationComplete: boolean;
  heroSmsAvailable: boolean;
  heroSmsStatus: 'ready' | 'refreshing' | 'stale' | 'loading' | 'unavailable';
  heroSmsSyncedAt?: Date;
  maxPricePerNumber: number;
}

export class CandidateLocationValidationError extends Error {
  constructor() {
    super('请选择三至十个可查询的候选地区。');
  }
}

export class MaxPricePerNumberValidationError extends Error {
  constructor() {
    super('每号最高价必须是大于等于 0 的数字。');
  }
}

interface RemoteCandidateLocationSnapshot {
  balance: number;
  countries: HeroSmsCountry[];
  offers: HeroSmsOffer[];
  fetchedAt: Date;
}

const REMOTE_REFRESH_INTERVAL_MS = 5 * 60 * 1000;
const REMOTE_REFRESH_FAILURE_RETRY_MS = 30 * 1000;

type RemoteSettingEndpoint = 'balance' | 'services' | 'countries' | 'offers';

function remoteErrorKind(error: unknown): string {
  if (error instanceof HeroSmsResponseError) return error.kind;
  if (error instanceof CandidateLocationValidationError) return 'response';
  return error instanceof Error && error.name ? error.name : 'unknown';
}

function logRemoteSettingRequest(
  level: 'info' | 'warn' | 'error',
  refreshId: number,
  endpoint: RemoteSettingEndpoint,
  outcome: 'success' | 'error',
  durationMs: number,
  error?: unknown,
): void {
  const kind = error ? ` kind=${remoteErrorKind(error)}` : '';
  process.stdout.write(`[herosms][${level}] 设置刷新 ${refreshId} endpoint=${endpoint} outcome=${outcome} duration_ms=${durationMs}${kind}\n`);
}

function completeConfiguration(locations: DefaultCandidateLocation[]): boolean {
  return locations.length >= MIN_CANDIDATE_POSITION_COUNT
    && locations.length <= MAX_CANDIDATE_POSITION_COUNT
    && locations.every((location, index) => (
    location.position === index + 1 && Boolean(location.countryName?.trim())
  ));
}

function queryableLocation(location: CandidateLocation | undefined): location is CandidateLocation & { defaultPrice: number; budgetStock: number } {
  return Boolean(
    location
    && location.name.trim()
    && location.defaultPrice !== undefined
    && Number.isFinite(location.defaultPrice)
    && location.defaultPrice >= 0
    && location.budgetStock !== undefined
    && Number.isFinite(location.budgetStock)
    && Number.isInteger(location.budgetStock)
    && location.budgetStock >= 0,
  );
}

export class DefaultCandidateLocations {
  private remoteSnapshot?: RemoteCandidateLocationSnapshot;
  private refreshPromise?: Promise<RemoteCandidateLocationSnapshot>;
  private refreshSettledPromise?: Promise<void>;
  private refreshSequence = 0;
  private nextRefreshAt = 0;
  private lastRefreshFailed = false;

  constructor(
    private readonly database: Database,
    private readonly heroSms: HeroSms,
    private readonly openAiServiceCode: string,
  ) {}

  async settings(): Promise<CandidateLocationSettings> {
    const [configuredLocations, maxPricePerNumber] = await Promise.all([
      this.database.defaultCandidateLocations(),
      this.database.maxPricePerNumber(),
    ]);
    const base = {
      configuredCountryIds: configuredLocations.map((location) => location.countryId),
      configuredLocations,
      configurationComplete: completeConfiguration(configuredLocations),
      maxPricePerNumber,
    };
    void this.refreshIfDue();
    const snapshot = this.remoteSnapshot;
    if (!snapshot) {
      return {
        ...base,
        heroSmsAvailable: false,
        heroSmsStatus: this.refreshPromise && !this.lastRefreshFailed ? 'loading' : 'unavailable',
        locations: [],
      };
    }
    const status = this.lastRefreshFailed ? 'stale' : this.refreshPromise ? 'refreshing' : 'ready';
    return {
      ...base,
      balance: snapshot.balance,
      locations: this.locationsWithOffers(snapshot.countries, snapshot.offers, maxPricePerNumber),
      heroSmsAvailable: true,
      heroSmsStatus: status,
      heroSmsSyncedAt: snapshot.fetchedAt,
    };
  }

  async refreshIfDue(): Promise<void> {
    if (!this.refreshPromise && Date.now() < this.nextRefreshAt) return;
    try {
      await this.startRefresh();
    } catch {
      // 页面读取使用数据库配置或上一份完整快照降级；失败细节已按接口记录。
    }
  }

  async waitForRefresh(): Promise<void> {
    await this.refreshSettledPromise;
  }

  async replace(countryIds: number[], maxPricePerNumber: number): Promise<void> {
    if (!Number.isFinite(maxPricePerNumber) || maxPricePerNumber < 0) {
      throw new MaxPricePerNumberValidationError();
    }
    if (countryIds.length < MIN_CANDIDATE_POSITION_COUNT || countryIds.length > MAX_CANDIDATE_POSITION_COUNT) {
      throw new CandidateLocationValidationError();
    }
    let completeSelected: { countryId: number; countryName: string }[];
    try {
      completeSelected = await this.completeSelectedLocations(countryIds, maxPricePerNumber);
    } catch (error) {
      // 供应商报价接口不可用时仍允许保存每号最高价：提交的候选地区必须与库中
      // 已保存配置逐位一致，地区名称沿用库中值，不引入未经验证的新地区。
      const existing = await this.database.completeDefaultCandidateLocations();
      if (!existing || existing.length !== countryIds.length
        || existing.some((location, index) => location.countryId !== countryIds[index])) {
        throw error;
      }
      completeSelected = existing.map((location) => ({ countryId: location.countryId, countryName: location.countryName }));
    }
    await this.database.saveCandidateSettings(completeSelected, maxPricePerNumber);
  }

  private async completeSelectedLocations(countryIds: number[], maxPricePerNumber: number): Promise<{ countryId: number; countryName: string }[]> {
    const snapshot = await this.startRefresh();
    const locations = this.locationsWithOffers(snapshot.countries, snapshot.offers, maxPricePerNumber);
    const locationById = new Map(locations.map((location) => [location.id, location]));
    const selected = countryIds.map((countryId) => locationById.get(countryId));
    return selected.map((location) => {
      if (!queryableLocation(location)) throw new CandidateLocationValidationError();
      return { countryId: location.id, countryName: location.name };
    });
  }

  private startRefresh(): Promise<RemoteCandidateLocationSnapshot> {
    if (this.refreshPromise) return this.refreshPromise;
    const refreshId = ++this.refreshSequence;
    const refresh = this.createRemoteSnapshotRefresh(refreshId);
    const pending = refresh.result.then((snapshot) => {
      this.remoteSnapshot = snapshot;
      this.lastRefreshFailed = false;
      this.nextRefreshAt = Date.now() + REMOTE_REFRESH_INTERVAL_MS;
      return snapshot;
    }, (error: unknown) => {
      this.lastRefreshFailed = true;
      this.nextRefreshAt = Date.now() + REMOTE_REFRESH_FAILURE_RETRY_MS;
      throw error;
    });
    this.refreshPromise = pending;
    const settled = refresh.settled.finally(() => {
      if (this.refreshPromise === pending) {
        this.refreshPromise = undefined;
        this.refreshSettledPromise = undefined;
      }
    });
    this.refreshSettledPromise = settled;
    return pending;
  }

  private createRemoteSnapshotRefresh(refreshId: number): {
    result: Promise<RemoteCandidateLocationSnapshot>;
    settled: Promise<void>;
  } {
    const requests = [
      this.measuredRequest(refreshId, 'balance', () => this.heroSms.balance()),
      this.measuredRequest(refreshId, 'services', async () => {
        const services = await this.heroSms.services();
        if (!services.some((service) => service.code === this.openAiServiceCode)) {
          throw new CandidateLocationValidationError();
        }
        return services;
      }),
      this.measuredRequest(refreshId, 'countries', () => this.heroSms.countries()),
      this.measuredRequest(refreshId, 'offers', () => this.heroSms.offers()),
    ] as const;
    const result = Promise.all(requests).then(([balance, _services, countries, offers]) => ({
      balance,
      countries,
      offers,
      fetchedAt: new Date(),
    }));
    const settled = Promise.allSettled(requests).then(() => undefined);
    return { result, settled };
  }

  private async measuredRequest<T>(
    refreshId: number,
    endpoint: RemoteSettingEndpoint,
    request: () => Promise<T>,
  ): Promise<T> {
    const startedAt = Date.now();
    try {
      const result = await request();
      logRemoteSettingRequest('info', refreshId, endpoint, 'success', Date.now() - startedAt);
      return result;
    } catch (error) {
      const level = remoteErrorKind(error) === 'response' ? 'error' : 'warn';
      logRemoteSettingRequest(level, refreshId, endpoint, 'error', Date.now() - startedAt, error);
      throw error;
    }
  }

  private locationsWithOffers(
    countries: HeroSmsCountry[],
    offers: HeroSmsOffer[],
    maxPricePerNumber: number,
  ): CandidateLocation[] {
    const offersByCountry = new Map(
      offers
        .filter((offer) => offer.serviceCode === this.openAiServiceCode)
        .map((offer) => [offer.countryId, offer]),
    );
    return countries
      .map((country) => {
        const offer = offersByCountry.get(country.id);
        return offer
          ? { ...country, defaultPrice: offer.defaultPrice, budgetStock: budgetStockAtPrice(offer.map, maxPricePerNumber) }
          : country;
      })
      .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN') || a.id - b.id);
  }
}
