import { Media } from '../../domain/entities/Media';
import type { Song } from '../../domain/entities/Song';
import type {
  Coordinate,
  IGeocoder,
  IMediaRepository,
  ISubscriberRepository,
  INotifier,
  INotificationLogger,
  IStorageService,
  IMessageBudget,
} from '../../domain/interfaces';
import { MessageLimitError } from '../../domain/entities/MessageLimitError';
import { resolvePostingPlace } from '../services/resolvePostingPlace';
import { mapInBatches, PHOTO_UPLOAD_BATCH_SIZE } from '../services/mapInBatches';
import { MediaMapper } from '../mappers/MediaMapper';
import type { MediaDto } from '../dtos';

interface MediaItem {
  mediaId: string;
  localUri: string;
  filename: string;
  /** Where the photo was taken (from EXIF GPS), when the device provides it. */
  coordinate?: Coordinate;
}

export interface ShareMediaInput {
  ownerId: string;
  items: MediaItem[];
  /**
   * Explicit place chosen/edited by the publisher. When set it is used as-is
   * ('' or whitespace → no place); when undefined the place is auto-resolved
   * from the items' GPS coordinates.
   */
  location?: string | null;
  /** The posting's song, when the publisher picked one. */
  song?: Song;
  /**
   * Where the publisher said the posting happened, when they picked a place
   * because their photos carried no GPS. Used only for items that have no fix
   * of their own — a real EXIF coordinate is always more precise than a city
   * centre, so it is never overridden.
   */
  coordinate?: Coordinate;
  /**
   * When the posting happened. Defaults to now; the history backfill passes the
   * window's real date so reconstructed trips sort into the feed chronologically
   * instead of piling up at the top (issue #81).
   */
  createdAt?: Date;
  /**
   * Whether to message subscribers. Defaults to true. The history backfill sets
   * it false: reconstructing ten past trips must not fire ten WhatsApp blasts at
   * every follower — those postings are feed-only and discovered in the gallery.
   */
  notify?: boolean;
  /** Marks the posting as reconstructed history rather than a live send. */
  backfilled?: boolean;
  /**
   * Urls a previous attempt already got into the cloud, by mediaId. Those items
   * are not uploaded again (issue #145): a share of ten photos that died on the
   * ninth used to re-send all ten on the retry, over the same connection that
   * had just failed to carry them.
   */
  uploadedUrls?: Readonly<Record<string, string>>;
  /**
   * Called as uploads land, so the caller can remember them for a retry. Only
   * ever reports items this attempt actually uploaded. Best-effort: a failure
   * here is swallowed, because losing the note is better than losing the post.
   */
  onUploaded?: (uploads: { mediaId: string; url: string }[]) => Promise<void>;
}

export interface ShareProgress {
  /** 'uploading' = photos → cloud storage; 'notifying' = messages → subscribers. */
  stage: 'uploading' | 'notifying';
  done: number;
  total: number;
}

export class ShareMediaUseCase {
  constructor(
    private readonly mediaRepo: IMediaRepository,
    private readonly subscriberRepo: ISubscriberRepository,
    private readonly notifier: INotifier,
    private readonly storage: IStorageService,
    private readonly geocoder?: IGeocoder,
    private readonly deliveryLog?: INotificationLogger,
    private readonly messageBudget?: IMessageBudget,
  ) {}

  async share(input: ShareMediaInput, onProgress?: (p: ShareProgress) => void): Promise<MediaDto[]> {
    if (!input.ownerId) throw new Error('ownerId is required');
    // Every item of one share() call carries the same postingId — the feed
    // groups on it to render the batch as a single posting.
    const postingId = `posting-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    await this.ensureMessagesLeft(input);
    let uploaded = 0;
    onProgress?.({ stage: 'uploading', done: 0, total: input.items.length });
    // The place lookup runs alongside the uploads — neither waits on the other.
    const [location, uploads] = await Promise.all([
      this.resolveLocation(input),
      // A few at a time, never all at once: the picker lets the publisher select
      // an unlimited number of photos, and each upload decodes a full-resolution
      // bitmap to downscale it. Uploading a whole selection concurrently is what
      // the iOS watchdog kills the app for (issue #77).
      //
      // Uploads within a batch finish in whatever order the network returns, so
      // `done` counts completions, not positions — it rises monotonically to
      // `total` but says nothing about which item just landed.
      mapInBatches(
        input.items,
        PHOTO_UPLOAD_BATCH_SIZE,
        async (item) => {
          // Photos from the server-push cache are already hosted remotely, and
          // so are any a previous attempt got through — neither needs sending
          // twice.
          const isRemote = item.localUri.startsWith('http://') || item.localUri.startsWith('https://');
          const remembered = input.uploadedUrls?.[item.mediaId];
          const url = remembered ?? (isRemote ? item.localUri : await this.storage.upload(item.localUri, item.filename));
          uploaded++;
          onProgress?.({ stage: 'uploading', done: uploaded, total: input.items.length });
          // `fresh` is what this attempt paid for: only those are worth
          // remembering, and re-reporting the rest would rewrite the same note.
          return { item, url, fresh: remembered == null && !isRemote };
        },
        {
          // Committed as each slot frees up rather than at the end, so a
          // failure part-way still leaves a usable note behind.
          onCommit: async (results): Promise<void> => {
            const fresh = results.filter(r => r.fresh).map(({ item, url }) => ({ mediaId: item.mediaId, url }));
            if (fresh.length === 0 || input.onUploaded == null) return;
            await this.safeLog(() => input.onUploaded?.(fresh));
          },
        },
      ),
    ]);

    const createdAt = input.createdAt ?? new Date();
    const mediaItems = uploads.map(({ item, url }) =>
      Media.create({
        id: item.mediaId,
        ownerId: input.ownerId,
        url,
        createdAt,
        postingId,
        ...(location != null ? { location } : {}),
        ...(input.song != null ? { song: input.song } : {}),
        // Keep the per-item fix, not just the reverse-geocoded label — the
        // Me-page globe plots the posting at this coordinate (issue #78).
        // Falls back to the place the publisher picked, so a batch of photos
        // with no GPS still lands somewhere real instead of nowhere.
        ...(item.coordinate ?? input.coordinate) != null
          ? { coordinate: (item.coordinate ?? input.coordinate) as Coordinate }
          : {},
        ...(input.backfilled === true ? { backfilled: true } : {}),
      }),
    );

    // One write for the whole batch. Per-item writes were a round-trip per
    // photo, and a failure halfway through left a posting whose feed card
    // showed some of its photos and whose missing rows nothing would ever
    // clean up. Now the posting lands complete or not at all — and a throw
    // here stops the share before any subscriber is told about it.
    await this.mediaRepo.saveMany(mediaItems);

    // Silent postings stop here: no subscriber lookup, no notifier, no delivery
    // rows. Suppressing the send later would still leave 'pending' deliveries
    // that look like failures in the audit trail.
    if (input.notify === false) {
      onProgress?.({ stage: 'notifying', done: 0, total: 0 });
      return mediaItems.map(m => MediaMapper.toDto(m));
    }

    const subscribers = await this.subscriberRepo.findActiveByPublisher(input.ownerId);
    onProgress?.({ stage: 'notifying', done: 0, total: subscribers.length });
    const photoIds = mediaItems.map(m => m.id);
    // Every (photo, subscriber) pair starts as 'pending' before any send, so a
    // crash mid-share still leaves a trace of what was never delivered.
    await this.safeLog(() =>
      this.deliveryLog?.logPending(
        subscribers.flatMap(s =>
          photoIds.map(photoId => ({ photoId, subscriberId: s.id, publisherId: input.ownerId })),
        ),
      ),
    );
    let notified = 0;
    await Promise.all(subscribers.map(async s => {
      try {
        await this.notifier.notify(s, mediaItems);
        await this.safeLog(() => this.deliveryLog?.markSent(photoIds, s.id));
      } catch {
        // The notifier has already exhausted its retries by the time it
        // throws. Record the failure instead of rethrowing — one unreachable
        // subscriber must not fail the whole share.
        await this.safeLog(() => this.deliveryLog?.markFailed(photoIds, s.id));
      }
      notified++;
      onProgress?.({ stage: 'notifying', done: notified, total: subscribers.length });
    }));

    return mediaItems.map(m => MediaMapper.toDto(m));
  }

  /**
   * Refuses the post, before any upload, when the plan lacks the messages to
   * reach every follower (issue #252). A budget that cannot be read never blocks
   * a post — the server enforces it again per send.
   */
  private async ensureMessagesLeft(input: ShareMediaInput): Promise<void> {
    if (input.notify === false || this.messageBudget == null) return;
    try {
      const followers = (await this.subscriberRepo.findActiveByPublisher(input.ownerId)).length;
      const shortfall = await this.messageBudget.shortfall(input.ownerId, followers, 1);
      if (shortfall != null) throw new MessageLimitError(shortfall);
    } catch (err) {
      if (err instanceof MessageLimitError) throw err;
    }
  }

  /** Delivery logging is best-effort: a broken log must never block a share. */
  private async safeLog(fn: () => Promise<void> | undefined): Promise<void> {
    try {
      await fn();
    } catch {
      // Worst case a row stays 'pending' — acceptable for an audit trail.
    }
  }

  /**
   * "City, Country" for the batch: the median coordinate of the items that
   * carry GPS, reverse-geocoded once. Null (never a throw) when no item has
   * GPS, no geocoder is wired, or the lookup fails — sharing must not block
   * on naming the place.
   */
  private async resolveLocation(input: ShareMediaInput): Promise<string | null> {
    // The publisher's explicit choice wins over GPS auto-resolution.
    if (input.location !== undefined) {
      const trimmed = input.location?.trim() ?? '';
      return trimmed === '' ? null : trimmed;
    }
    if (this.geocoder == null) return null;
    return resolvePostingPlace(
      this.geocoder,
      input.items.map(i => i.coordinate).filter((c): c is Coordinate => c != null),
    );
  }
}
