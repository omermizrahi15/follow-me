import { ShareMediaUseCase } from './ShareMediaUseCase';
import { PHOTO_UPLOAD_BATCH_SIZE } from '../services/mapInBatches';
import { MessageLimitError } from '../../domain/entities/MessageLimitError';
import type { IMessageBudget } from '../../domain/interfaces';
import { Subscriber } from '../../domain/entities/Subscriber';
import type { Media } from '../../domain/entities/Media';
import {
  FailingMediaRepository,
  FakeGeocoder,
  InMemoryMediaRepository,
  InMemorySubscriberRepository,
  InMemoryNotifier,
  InMemoryNotificationLogger,
  InMemoryStorageService,
} from '../../test-support/fakes';

function makeSubscriber(id: string, publisherId: string): Subscriber {
  return Subscriber.create({ id, publisherId, contactHandle: '+972501234567', status: 'active' });
}

function makeSut(): {
  useCase: ShareMediaUseCase;
  mediaRepo: InMemoryMediaRepository;
  subscriberRepo: InMemorySubscriberRepository;
  notifier: InMemoryNotifier;
  geocoder: FakeGeocoder;
  deliveryLog: InMemoryNotificationLogger;
} {
  const mediaRepo = new InMemoryMediaRepository();
  const subscriberRepo = new InMemorySubscriberRepository();
  const notifier = new InMemoryNotifier();
  const storage = new InMemoryStorageService();
  const geocoder = new FakeGeocoder();
  const deliveryLog = new InMemoryNotificationLogger();
  const useCase = new ShareMediaUseCase(mediaRepo, subscriberRepo, notifier, storage, geocoder, deliveryLog);
  return { useCase, mediaRepo, subscriberRepo, notifier, geocoder, deliveryLog };
}

const singleItem = [{ mediaId: 'media-1', localUri: 'file:///local/photo.jpg', filename: 'photo.jpg' }];
const multipleItems = [
  { mediaId: 'media-1', localUri: 'file:///local/a.jpg', filename: 'a.jpg' },
  { mediaId: 'media-2', localUri: 'file:///local/b.jpg', filename: 'b.jpg' },
  { mediaId: 'media-3', localUri: 'file:///local/c.jpg', filename: 'c.jpg' },
];

describe('ShareMediaUseCase — a connection that drops mid-share', () => {
  /** Storage that counts uploads and can refuse named files. */
  class CountingStorage extends InMemoryStorageService {
    uploaded: string[] = [];
    failing = new Set<string>();

    override async upload(localUri: string, filename: string): Promise<string> {
      if (this.failing.has(filename)) throw new TypeError('Network request failed');
      this.uploaded.push(filename);
      return super.upload(localUri, filename);
    }
  }

  function sutWith(storage: CountingStorage): ShareMediaUseCase {
    return new ShareMediaUseCase(
      new InMemoryMediaRepository(),
      new InMemorySubscriberRepository(),
      new InMemoryNotifier(),
      storage,
    );
  }

  it('reports each upload as it lands, so a retry knows what not to repeat', async (): Promise<void> => {
    const storage = new CountingStorage();
    const checkpointed: { mediaId: string; url: string }[] = [];

    await sutWith(storage).share({
      ownerId: 'user-1',
      items: multipleItems,
      onUploaded: uploads => {
        checkpointed.push(...uploads);
        return Promise.resolve();
      },
    });

    expect(checkpointed.map(u => u.mediaId).sort()).toEqual(['media-1', 'media-2', 'media-3']);
    expect(checkpointed.every(u => u.url.startsWith('https://mock-cdn.test/'))).toBe(true);
  });

  it('checkpoints the ones that landed even when a later upload fails', async (): Promise<void> => {
    // The photo-90-of-100 case: what got through has to survive the throw, or
    // the retry pays for all of it again (issue #145).
    const storage = new CountingStorage();
    storage.failing.add('c.jpg');
    const checkpointed: { mediaId: string; url: string }[] = [];

    await expect(
      sutWith(storage).share({
        ownerId: 'user-1',
        items: multipleItems,
        onUploaded: uploads => {
          checkpointed.push(...uploads);
          return Promise.resolve();
        },
      }),
    ).rejects.toThrow('Network request failed');

    expect(checkpointed.map(u => u.mediaId).sort()).toEqual(['media-1', 'media-2']);
  });

  it('reuses a url from the failed attempt instead of uploading it again', async (): Promise<void> => {
    const storage = new CountingStorage();

    await sutWith(storage).share({
      ownerId: 'user-1',
      items: multipleItems,
      uploadedUrls: { 'media-1': 'https://mock-cdn.test/a.jpg', 'media-2': 'https://mock-cdn.test/b.jpg' },
    });

    expect(storage.uploaded).toEqual(['c.jpg']);
  });

  it('posts the remembered url, not a placeholder', async (): Promise<void> => {
    const mediaRepo = new InMemoryMediaRepository();
    const useCase = new ShareMediaUseCase(
      mediaRepo,
      new InMemorySubscriberRepository(),
      new InMemoryNotifier(),
      new CountingStorage(),
    );

    const dtos = await useCase.share({
      ownerId: 'user-1',
      items: singleItem,
      uploadedUrls: { 'media-1': 'https://mock-cdn.test/already-there.jpg' },
    });

    expect(dtos[0]?.url).toBe('https://mock-cdn.test/already-there.jpg');
  });

  it('does not re-checkpoint what it never uploaded', async (): Promise<void> => {
    const checkpointed: { mediaId: string; url: string }[] = [];

    await sutWith(new CountingStorage()).share({
      ownerId: 'user-1',
      items: multipleItems,
      uploadedUrls: { 'media-1': 'https://mock-cdn.test/a.jpg' },
      onUploaded: uploads => {
        checkpointed.push(...uploads);
        return Promise.resolve();
      },
    });

    expect(checkpointed.map(u => u.mediaId).sort()).toEqual(['media-2', 'media-3']);
  });

  it('shares anyway when the checkpoint cannot be written', async (): Promise<void> => {
    // Remembering progress is an optimisation for the next attempt. Failing
    // this attempt over it would be strictly worse than not having it.
    const dtos = await sutWith(new CountingStorage()).share({
      ownerId: 'user-1',
      items: singleItem,
      onUploaded: () => Promise.reject(new Error('disk full')),
    });

    expect(dtos).toHaveLength(1);
  });
});

describe('ShareMediaUseCase — single item', () => {
  it('saves the media and returns a dto', async (): Promise<void> => {
    const { useCase, mediaRepo } = makeSut();
    const dtos = await useCase.share({ ownerId: 'user-1', items: singleItem });
    expect(dtos).toHaveLength(1);
    expect(dtos[0]?.id).toBe('media-1');
    expect(dtos[0]?.url).toBe('https://mock-cdn.test/photo.jpg');
    expect(mediaRepo.all()).toHaveLength(1);
  });
});

describe('ShareMediaUseCase — multiple items', () => {
  it('saves all media to the repository', async (): Promise<void> => {
    const { useCase, mediaRepo } = makeSut();
    await useCase.share({ ownerId: 'user-1', items: multipleItems });
    expect(mediaRepo.all()).toHaveLength(3);
  });

  it('returns a dto for every uploaded item', async (): Promise<void> => {
    const { useCase } = makeSut();
    const dtos = await useCase.share({ ownerId: 'user-1', items: multipleItems });
    expect(dtos).toHaveLength(3);
    expect(dtos.map(d => d.id)).toEqual(['media-1', 'media-2', 'media-3']);
  });

  it('sends ONE notification per subscriber containing all media', async (): Promise<void> => {
    const { useCase, subscriberRepo, notifier } = makeSut();
    await subscriberRepo.save(makeSubscriber('sub-1', 'user-1'));
    await subscriberRepo.save(makeSubscriber('sub-2', 'user-1'));
    await useCase.share({ ownerId: 'user-1', items: multipleItems });
    expect(notifier.sent).toHaveLength(2);
    expect(notifier.sent[0]?.media).toHaveLength(3);
    expect(notifier.sent[1]?.media).toHaveLength(3);
  });

  it('does not send separate notifications for each media item', async (): Promise<void> => {
    const { useCase, subscriberRepo, notifier } = makeSut();
    await subscriberRepo.save(makeSubscriber('sub-1', 'user-1'));
    await useCase.share({ ownerId: 'user-1', items: multipleItems });
    expect(notifier.sent).toHaveLength(1);
  });
});

describe('ShareMediaUseCase — upload fan-out', () => {
  const manyItems = Array.from({ length: 12 }, (_, i) => ({
    mediaId: `media-${i}`,
    localUri: `file:///local/${i}.jpg`,
    filename: `${i}.jpg`,
  }));

  /** Storage that reports how many uploads overlapped at their peak. */
  class CountingStorageService extends InMemoryStorageService {
    inFlight = 0;
    peak = 0;
    override async upload(localUri: string, filename: string): Promise<string> {
      this.inFlight += 1;
      this.peak = Math.max(this.peak, this.inFlight);
      // Yield so overlapping uploads actually accumulate before any resolves.
      await Promise.resolve();
      const url = await super.upload(localUri, filename);
      this.inFlight -= 1;
      return url;
    }
  }

  function makeCountingSut(): { useCase: ShareMediaUseCase; storage: CountingStorageService } {
    const storage = new CountingStorageService();
    const useCase = new ShareMediaUseCase(
      new InMemoryMediaRepository(),
      new InMemorySubscriberRepository(),
      new InMemoryNotifier(),
      storage,
    );
    return { useCase, storage };
  }

  // The picker has no selection limit and each upload decodes a full-resolution
  // bitmap, so uploading a whole selection at once is what the iOS watchdog
  // kills the app for (issue #77).
  it('never runs more than a bounded number of uploads at once (watchdog OOM guard)', async (): Promise<void> => {
    const { useCase, storage } = makeCountingSut();

    const dtos = await useCase.share({ ownerId: 'user-1', items: manyItems });

    expect(dtos).toHaveLength(12);
    expect(storage.peak).toBeLessThanOrEqual(PHOTO_UPLOAD_BATCH_SIZE);
  });

  it('keeps the items in the order they were picked', async (): Promise<void> => {
    const { useCase } = makeCountingSut();
    const dtos = await useCase.share({ ownerId: 'user-1', items: manyItems });
    expect(dtos.map(d => d.id)).toEqual(manyItems.map(i => i.mediaId));
  });

  it('reports upload progress up to the full total', async (): Promise<void> => {
    const { useCase } = makeCountingSut();
    const seen: number[] = [];

    await useCase.share({ ownerId: 'user-1', items: manyItems }, p => {
      if (p.stage === 'uploading') seen.push(p.done);
    });

    expect(seen[0]).toBe(0);
    expect(seen[seen.length - 1]).toBe(12);
  });
});

describe('ShareMediaUseCase — posting grouping', () => {
  it('stamps every item of one share with the same postingId', async (): Promise<void> => {
    const { useCase, mediaRepo } = makeSut();
    await useCase.share({ ownerId: 'user-1', items: multipleItems });
    const postingIds = mediaRepo.all().map(m => m.postingId);
    expect(postingIds[0]).toBeDefined();
    expect(new Set(postingIds).size).toBe(1);
  });

  it('uses a different postingId for each share call', async (): Promise<void> => {
    const { useCase, mediaRepo } = makeSut();
    await useCase.share({ ownerId: 'user-1', items: singleItem });
    await useCase.share({
      ownerId: 'user-1',
      items: [{ mediaId: 'media-2', localUri: 'file:///local/d.jpg', filename: 'd.jpg' }],
    });
    const postingIds = mediaRepo.all().map(m => m.postingId);
    expect(new Set(postingIds).size).toBe(2);
  });

});

describe('ShareMediaUseCase — posting song', () => {
  const song = { title: 'Vienna', artist: 'Billy Joel' };

  it('stamps the chosen song on every item of the posting', async (): Promise<void> => {
    const { useCase, mediaRepo } = makeSut();
    await useCase.share({ ownerId: 'user-1', items: multipleItems, song });
    expect(mediaRepo.all().every(m => m.song?.title === 'Vienna')).toBe(true);
  });

  it('leaves media without a song when none was chosen', async (): Promise<void> => {
    const { useCase, mediaRepo } = makeSut();
    await useCase.share({ ownerId: 'user-1', items: multipleItems });
    expect(mediaRepo.all().every(m => m.song == null)).toBe(true);
  });
});

describe('ShareMediaUseCase — posting location', () => {
  const lisbonItems = [
    { mediaId: 'media-1', localUri: 'file:///local/a.jpg', filename: 'a.jpg', coordinate: { latitude: 38.71, longitude: -9.13 } },
    { mediaId: 'media-2', localUri: 'file:///local/b.jpg', filename: 'b.jpg', coordinate: { latitude: 38.73, longitude: -9.15 } },
    { mediaId: 'media-3', localUri: 'file:///local/c.jpg', filename: 'c.jpg' }, // no GPS
  ];

  // The label alone can't be plotted — the Me-page globe needs the raw fix, so
  // each item keeps its own coordinate rather than only the batch's place name.
  it('persists each item’s own coordinate, not just the place label', async (): Promise<void> => {
    const { useCase, mediaRepo, geocoder } = makeSut();
    geocoder.returns('Lisbon, Portugal');
    await useCase.share({ ownerId: 'user-1', items: lisbonItems });
    expect(mediaRepo.all().map(m => m.coordinate)).toEqual([
      { latitude: 38.71, longitude: -9.13 },
      { latitude: 38.73, longitude: -9.15 },
      undefined, // the item with no GPS stays unplotted
    ]);
  });

  it('stamps the geocoded place on every item of the posting', async (): Promise<void> => {
    const { useCase, mediaRepo, geocoder } = makeSut();
    geocoder.returns('Lisbon, Portugal');
    await useCase.share({ ownerId: 'user-1', items: lisbonItems });
    expect(mediaRepo.all().map(m => m.location)).toEqual([
      'Lisbon, Portugal', 'Lisbon, Portugal', 'Lisbon, Portugal',
    ]);
  });

  it('geocodes once per share, at the batch median coordinate', async (): Promise<void> => {
    const { useCase, geocoder } = makeSut();
    await useCase.share({ ownerId: 'user-1', items: lisbonItems });
    expect(geocoder.calls).toEqual([{ latitude: 38.72, longitude: -9.14 }]);
  });

  it('names both places when the batch spans two cities, largest group first', async (): Promise<void> => {
    const { useCase, mediaRepo, geocoder } = makeSut();
    geocoder.returnsInOrder('Lisbon, Portugal', 'Porto, Portugal');
    await useCase.share({
      ownerId: 'user-1',
      items: [
        { mediaId: 'm1', localUri: 'file:///a.jpg', filename: 'a.jpg', coordinate: { latitude: 38.71, longitude: -9.13 } },
        { mediaId: 'm2', localUri: 'file:///b.jpg', filename: 'b.jpg', coordinate: { latitude: 38.73, longitude: -9.15 } },
        { mediaId: 'm3', localUri: 'file:///c.jpg', filename: 'c.jpg', coordinate: { latitude: 41.15, longitude: -8.61 } },
      ],
    });
    expect(mediaRepo.all().every(m => m.location === 'Lisbon, Portugal & Porto, Portugal')).toBe(true);
  });

  it('names up to three places for a multi-city batch', async (): Promise<void> => {
    const { useCase, mediaRepo, geocoder } = makeSut();
    geocoder.returnsInOrder('Lisbon, Portugal', 'Madrid, Spain', 'Rome, Italy');
    await useCase.share({
      ownerId: 'user-1',
      items: [
        { mediaId: 'm1', localUri: 'file:///a.jpg', filename: 'a.jpg', coordinate: { latitude: 38.72, longitude: -9.14 } },
        { mediaId: 'm2', localUri: 'file:///b.jpg', filename: 'b.jpg', coordinate: { latitude: 40.42, longitude: -3.70 } },
        { mediaId: 'm3', localUri: 'file:///c.jpg', filename: 'c.jpg', coordinate: { latitude: 41.90, longitude: 12.50 } },
      ],
    });
    expect(mediaRepo.all().every(m => m.location === 'Lisbon, Portugal, Madrid, Spain & Rome, Italy')).toBe(true);
  });

  it('uses the publisher-edited place verbatim and skips geocoding', async (): Promise<void> => {
    const { useCase, mediaRepo, geocoder } = makeSut();
    await useCase.share({ ownerId: 'user-1', items: lisbonItems, location: 'Secret beach 🏖️' });
    expect(geocoder.calls).toHaveLength(0);
    expect(mediaRepo.all().every(m => m.location === 'Secret beach 🏖️')).toBe(true);
  });

  it('treats an explicitly cleared place (empty string) as no place', async (): Promise<void> => {
    const { useCase, mediaRepo, geocoder } = makeSut();
    await useCase.share({ ownerId: 'user-1', items: lisbonItems, location: '' });
    expect(geocoder.calls).toHaveLength(0);
    expect(mediaRepo.all().every(m => m.location == null)).toBe(true);
  });

  it('dedupes clusters that resolve to the same place name', async (): Promise<void> => {
    const { useCase, mediaRepo, geocoder } = makeSut();
    geocoder.returns('Lisbon, Portugal'); // both clusters resolve identically
    await useCase.share({
      ownerId: 'user-1',
      items: [
        { mediaId: 'm1', localUri: 'file:///a.jpg', filename: 'a.jpg', coordinate: { latitude: 38.72, longitude: -9.14 } },
        { mediaId: 'm2', localUri: 'file:///b.jpg', filename: 'b.jpg', coordinate: { latitude: 39.40, longitude: -9.14 } },
      ],
    });
    expect(mediaRepo.all().every(m => m.location === 'Lisbon, Portugal')).toBe(true);
  });

  it('does not geocode when no item carries GPS', async (): Promise<void> => {
    const { useCase, mediaRepo, geocoder } = makeSut();
    await useCase.share({ ownerId: 'user-1', items: multipleItems });
    expect(geocoder.calls).toHaveLength(0);
    expect(mediaRepo.all().every(m => m.location == null)).toBe(true);
  });

  it('still shares when the geocoder fails', async (): Promise<void> => {
    const { useCase, mediaRepo, geocoder } = makeSut();
    geocoder.failOnNextCall();
    const dtos = await useCase.share({ ownerId: 'user-1', items: lisbonItems });
    expect(dtos).toHaveLength(3);
    expect(mediaRepo.all().every(m => m.location == null)).toBe(true);
  });

  it('leaves location empty when the geocoder cannot resolve the place', async (): Promise<void> => {
    const { useCase, mediaRepo, geocoder } = makeSut();
    geocoder.returns(null);
    await useCase.share({ ownerId: 'user-1', items: lisbonItems });
    expect(mediaRepo.all().every(m => m.location == null)).toBe(true);
  });

  it('works without a geocoder wired at all', async (): Promise<void> => {
    const mediaRepo = new InMemoryMediaRepository();
    const useCase = new ShareMediaUseCase(
      mediaRepo, new InMemorySubscriberRepository(), new InMemoryNotifier(), new InMemoryStorageService(),
    );
    const dtos = await useCase.share({ ownerId: 'user-1', items: lisbonItems });
    expect(dtos).toHaveLength(3);
    expect(mediaRepo.all().every(m => m.location == null)).toBe(true);
  });
});

describe('ShareMediaUseCase — subscriber filtering', () => {
  it('notifies all active subscribers', async (): Promise<void> => {
    const { useCase, subscriberRepo, notifier } = makeSut();
    await subscriberRepo.save(makeSubscriber('sub-1', 'user-1'));
    await subscriberRepo.save(makeSubscriber('sub-2', 'user-1'));
    await useCase.share({ ownerId: 'user-1', items: singleItem });
    expect(notifier.wasNotified('sub-1')).toBe(true);
    expect(notifier.wasNotified('sub-2')).toBe(true);
  });

  it('does not notify revoked subscribers', async (): Promise<void> => {
    const { useCase, subscriberRepo, notifier } = makeSut();
    const revoked = Subscriber.create({ id: 'sub-revoked', publisherId: 'user-1', contactHandle: '+972509999999', status: 'revoked' });
    await subscriberRepo.save(revoked);
    await useCase.share({ ownerId: 'user-1', items: singleItem });
    expect(notifier.sent).toHaveLength(0);
  });

  it('does not notify subscribers of other publishers', async (): Promise<void> => {
    const { useCase, subscriberRepo, notifier } = makeSut();
    await subscriberRepo.save(makeSubscriber('sub-other', 'user-2'));
    await useCase.share({ ownerId: 'user-1', items: singleItem });
    expect(notifier.sent).toHaveLength(0);
  });
});

describe('ShareMediaUseCase — delivery logging', () => {
  it('marks every (photo, subscriber) pair sent on success', async (): Promise<void> => {
    const { useCase, subscriberRepo, deliveryLog } = makeSut();
    await subscriberRepo.save(makeSubscriber('sub-1', 'user-1'));
    await subscriberRepo.save(makeSubscriber('sub-2', 'user-1'));
    await useCase.share({ ownerId: 'user-1', items: multipleItems });
    expect(deliveryLog.all()).toHaveLength(6); // 3 photos × 2 subscribers
    expect(deliveryLog.all().every(d => d.status === 'sent')).toBe(true);
    expect(deliveryLog.statusOf('media-1', 'sub-1')).toBe('sent');
  });

  it('stamps the publisher on every delivery entry', async (): Promise<void> => {
    const { useCase, subscriberRepo, deliveryLog } = makeSut();
    await subscriberRepo.save(makeSubscriber('sub-1', 'user-1'));
    await useCase.share({ ownerId: 'user-1', items: singleItem });
    expect(deliveryLog.all().every(d => d.publisherId === 'user-1')).toBe(true);
  });

  it('marks deliveries failed when the notifier gives up, without failing the share', async (): Promise<void> => {
    const { useCase, subscriberRepo, notifier, deliveryLog } = makeSut();
    await subscriberRepo.save(makeSubscriber('sub-ok', 'user-1'));
    await subscriberRepo.save(makeSubscriber('sub-bad', 'user-1'));
    notifier.failFor('sub-bad');

    const dtos = await useCase.share({ ownerId: 'user-1', items: singleItem });

    expect(dtos).toHaveLength(1); // the share itself succeeds
    expect(deliveryLog.statusOf('media-1', 'sub-ok')).toBe('sent');
    expect(deliveryLog.statusOf('media-1', 'sub-bad')).toBe('failed');
  });

  it('still notifies the other subscribers when one delivery fails', async (): Promise<void> => {
    const { useCase, subscriberRepo, notifier } = makeSut();
    await subscriberRepo.save(makeSubscriber('sub-bad', 'user-1'));
    await subscriberRepo.save(makeSubscriber('sub-ok', 'user-1'));
    notifier.failFor('sub-bad');
    await useCase.share({ ownerId: 'user-1', items: singleItem });
    expect(notifier.wasNotified('sub-ok')).toBe(true);
  });

  it('logs nothing when there are no subscribers', async (): Promise<void> => {
    const { useCase, deliveryLog } = makeSut();
    await useCase.share({ ownerId: 'user-1', items: multipleItems });
    expect(deliveryLog.all()).toHaveLength(0);
  });

  it('still shares and notifies when the delivery log is down', async (): Promise<void> => {
    const { useCase, subscriberRepo, notifier, deliveryLog } = makeSut();
    await subscriberRepo.save(makeSubscriber('sub-1', 'user-1'));
    deliveryLog.failing = true;
    const dtos = await useCase.share({ ownerId: 'user-1', items: singleItem });
    expect(dtos).toHaveLength(1);
    expect(notifier.wasNotified('sub-1')).toBe(true);
  });

  it('works without a delivery log wired at all', async (): Promise<void> => {
    const notifier = new InMemoryNotifier();
    const subscriberRepo = new InMemorySubscriberRepository();
    await subscriberRepo.save(makeSubscriber('sub-1', 'user-1'));
    const useCase = new ShareMediaUseCase(
      new InMemoryMediaRepository(), subscriberRepo, notifier, new InMemoryStorageService(),
    );
    await useCase.share({ ownerId: 'user-1', items: singleItem });
    expect(notifier.wasNotified('sub-1')).toBe(true);
  });
});

describe('ShareMediaUseCase — history backfill (issue #81)', () => {
  it('back-dates the posting to the supplied date', async (): Promise<void> => {
    const { useCase, mediaRepo } = makeSut();
    const when = new Date('2026-03-14T10:00:00Z');
    await useCase.share({ ownerId: 'user-1', items: multipleItems, createdAt: when });
    expect(mediaRepo.all().map(m => m.createdAt)).toEqual([when, when, when]);
  });

  it('defaults to now when no date is supplied', async (): Promise<void> => {
    const { useCase, mediaRepo } = makeSut();
    const before = Date.now();
    await useCase.share({ ownerId: 'user-1', items: singleItem });
    const createdAt = mediaRepo.all()[0]?.createdAt.getTime() ?? 0;
    expect(createdAt).toBeGreaterThanOrEqual(before);
    expect(createdAt).toBeLessThanOrEqual(Date.now());
  });

  it('sends no notifications at all when notify is false', async (): Promise<void> => {
    const { useCase, subscriberRepo, notifier } = makeSut();
    await subscriberRepo.save(makeSubscriber('sub-1', 'user-1'));
    await subscriberRepo.save(makeSubscriber('sub-2', 'user-1'));

    await useCase.share({ ownerId: 'user-1', items: multipleItems, notify: false });

    expect(notifier.sent).toEqual([]);
  });

  it('writes no delivery rows when notify is false', async (): Promise<void> => {
    const { useCase, subscriberRepo, deliveryLog } = makeSut();
    await subscriberRepo.save(makeSubscriber('sub-1', 'user-1'));

    await useCase.share({ ownerId: 'user-1', items: singleItem, notify: false });

    // A suppressed send must leave no trace — a 'pending' row with no attempt
    // would read as a delivery that silently failed.
    expect(await deliveryLog.findByPhoto('media-1')).toEqual([]);
  });

  it('still saves the media and returns dtos when notify is false', async (): Promise<void> => {
    const { useCase, mediaRepo } = makeSut();
    const dtos = await useCase.share({ ownerId: 'user-1', items: multipleItems, notify: false });
    expect(dtos).toHaveLength(3);
    expect(mediaRepo.all()).toHaveLength(3);
  });

  it('notifies as usual when notify is omitted or true', async (): Promise<void> => {
    const { useCase, subscriberRepo, notifier } = makeSut();
    await subscriberRepo.save(makeSubscriber('sub-1', 'user-1'));

    await useCase.share({ ownerId: 'user-1', items: singleItem });
    await useCase.share({ ownerId: 'user-1', items: singleItem, notify: true });

    expect(notifier.sent).toHaveLength(2);
  });

  it('flags backfilled items so the feed can tell them from live sends', async (): Promise<void> => {
    const { useCase, mediaRepo } = makeSut();
    await useCase.share({ ownerId: 'user-1', items: singleItem, notify: false, backfilled: true });
    expect(mediaRepo.all()[0]?.backfilled).toBe(true);
  });

  it('leaves live postings unflagged', async (): Promise<void> => {
    const { useCase, mediaRepo } = makeSut();
    await useCase.share({ ownerId: 'user-1', items: singleItem });
    expect(mediaRepo.all()[0]?.backfilled).toBe(false);
  });
});

describe('ShareMediaUseCase — storing the posting', () => {
  /** Counts writes, to keep a post from going back to a request per photo. */
  class CountingMediaRepository extends InMemoryMediaRepository {
    writes = 0;

    override saveMany(media: Media[]): Promise<void> {
      this.writes++;
      return super.saveMany(media);
    }
  }

  it('stores the whole batch in one write', async (): Promise<void> => {
    const mediaRepo = new CountingMediaRepository();
    const useCase = new ShareMediaUseCase(
      mediaRepo,
      new InMemorySubscriberRepository(),
      new InMemoryNotifier(),
      new InMemoryStorageService(),
    );

    await useCase.share({ ownerId: 'user-1', items: multipleItems });

    expect(mediaRepo.writes).toBe(1);
    expect(mediaRepo.all()).toHaveLength(3);
  });

  it('leaves no half-written posting when the write fails', async (): Promise<void> => {
    const mediaRepo = new FailingMediaRepository();
    const subscriberRepo = new InMemorySubscriberRepository();
    const notifier = new InMemoryNotifier();
    const deliveryLog = new InMemoryNotificationLogger();
    await subscriberRepo.save(makeSubscriber('sub-1', 'user-1'));
    const useCase = new ShareMediaUseCase(
      mediaRepo,
      subscriberRepo,
      notifier,
      new InMemoryStorageService(),
      undefined,
      deliveryLog,
    );

    await expect(useCase.share({ ownerId: 'user-1', items: multipleItems })).rejects.toThrow(
      'media insert rejected',
    );

    // Nothing stored, and — just as important — nobody told about a posting
    // that does not exist.
    expect(mediaRepo.all()).toHaveLength(0);
    expect(notifier.sent).toHaveLength(0);
    expect(await deliveryLog.findByPhoto('media-1')).toEqual([]);
  });
});

describe('ShareMediaUseCase — input validation', () => {
  it('throws before uploading when ownerId is empty', async (): Promise<void> => {
    const { useCase, mediaRepo } = makeSut();
    await expect(
      useCase.share({ ownerId: '', items: singleItem }),
    ).rejects.toThrow('ownerId is required');
    expect(mediaRepo.all()).toHaveLength(0);
  });
});

describe('ShareMediaUseCase — upload concurrency (issue #197)', () => {
  /** Storage that holds every upload open so the peak in-flight count is observable. */
  class GatedStorage extends InMemoryStorageService {
    inFlight = 0;
    peak = 0;
    private waiting: (() => void)[] = [];

    override async upload(localUri: string, filename: string): Promise<string> {
      this.inFlight++;
      this.peak = Math.max(this.peak, this.inFlight);
      await new Promise<void>(resolve => this.waiting.push(resolve));
      this.inFlight--;
      return super.upload(localUri, filename);
    }

    /** Releases uploads one at a time until none are left. */
    async drain(): Promise<void> {
      for (let i = 0; i < 100; i++) {
        await new Promise<void>(resolve => setImmediate(resolve));
        const next = this.waiting.shift();
        if (next != null) next();
        else if (this.inFlight === 0) return;
      }
    }
  }

  const twelve = Array.from({ length: 12 }, (_, i) => ({
    mediaId: `media-${i}`,
    localUri: `file:///local/${i}.jpg`,
    filename: `${i}.jpg`,
  }));

  it('uploads several photos at once, but never more than the ceiling', async (): Promise<void> => {
    const storage = new GatedStorage();
    const useCase = new ShareMediaUseCase(
      new InMemoryMediaRepository(),
      new InMemorySubscriberRepository(),
      new InMemoryNotifier(),
      storage,
    );

    const sharing = useCase.share({ ownerId: 'user-1', items: twelve, notify: false });
    await storage.drain();
    await sharing;

    expect(storage.peak).toBeGreaterThan(1);
    expect(storage.peak).toBeLessThanOrEqual(PHOTO_UPLOAD_BATCH_SIZE);
  });

  it('stops picking up new photos once one upload fails', async (): Promise<void> => {
    class FailingSecond extends GatedStorage {
      started = 0;
      override async upload(localUri: string, filename: string): Promise<string> {
        this.started++;
        if (filename === '1.jpg') throw new TypeError('Network request failed');
        return super.upload(localUri, filename);
      }
    }
    const storage = new FailingSecond();
    const useCase = new ShareMediaUseCase(
      new InMemoryMediaRepository(),
      new InMemorySubscriberRepository(),
      new InMemoryNotifier(),
      storage,
    );

    const sharing = useCase.share({ ownerId: 'user-1', items: twelve, notify: false });
    const outcome = expect(sharing).rejects.toThrow('Network request failed');
    await storage.drain();
    await outcome;

    expect(storage.started).toBeLessThan(twelve.length);
  });
});

describe('ShareMediaUseCase — the plan has too few messages left (issue #252)', () => {
  function sutWithBudget(budget: IMessageBudget): {
    useCase: ShareMediaUseCase;
    mediaRepo: InMemoryMediaRepository;
    notifier: InMemoryNotifier;
    storage: InMemoryStorageService;
  } {
    const mediaRepo = new InMemoryMediaRepository();
    const subscriberRepo = new InMemorySubscriberRepository();
    void subscriberRepo.save(makeSubscriber('s1', 'owner-1'));
    void subscriberRepo.save(makeSubscriber('s2', 'owner-1'));
    const notifier = new InMemoryNotifier();
    const storage = new InMemoryStorageService();
    const useCase = new ShareMediaUseCase(
      mediaRepo, subscriberRepo, notifier, storage, undefined, undefined, budget,
    );
    return { useCase, mediaRepo, notifier, storage };
  }

  it('asks about every active follower, before anything is uploaded', async () => {
    const shortfall = jest.fn().mockResolvedValue(null);
    const { useCase } = sutWithBudget({ shortfall });
    await useCase.share({ ownerId: 'owner-1', items: singleItem });
    expect(shortfall).toHaveBeenCalledWith('owner-1', 2, 1);
  });

  it('refuses the whole post when it will not fit: nothing uploaded, saved or sent', async () => {
    const shortfall = { needed: 2, remaining: 1, followers: 2 };
    const budget: IMessageBudget = { shortfall: jest.fn().mockResolvedValue(shortfall) };
    const { useCase, mediaRepo, notifier, storage } = sutWithBudget(budget);
    const upload = jest.spyOn(storage, 'upload');

    await expect(useCase.share({ ownerId: 'owner-1', items: singleItem })).rejects.toBeInstanceOf(MessageLimitError);

    expect(upload).not.toHaveBeenCalled();
    expect(await mediaRepo.findByOwner('owner-1', { limit: 10 })).toHaveLength(0);
    expect(notifier.sent).toHaveLength(0);
  });

  it('does not ask for a silent posting (nobody is messaged)', async () => {
    const shortfall = jest.fn().mockResolvedValue({ needed: 9, remaining: 0, followers: 9 });
    const { useCase } = sutWithBudget({ shortfall });
    await expect(useCase.share({ ownerId: 'owner-1', items: singleItem, notify: false })).resolves.toHaveLength(1);
    expect(shortfall).not.toHaveBeenCalled();
  });

  it('a budget that cannot be read never blocks a post', async () => {
    const budget: IMessageBudget = { shortfall: jest.fn().mockRejectedValue(new Error('offline')) };
    const { useCase, notifier } = sutWithBudget(budget);
    await expect(useCase.share({ ownerId: 'owner-1', items: singleItem })).resolves.toHaveLength(1);
    expect(notifier.sent).toHaveLength(2);
  });
});
