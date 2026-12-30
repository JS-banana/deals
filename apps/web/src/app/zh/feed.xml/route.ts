import { renderFeed } from '@/lib/feed';

export const dynamic = 'force-dynamic';

export const GET = (request: Request) => renderFeed('zh', request);
