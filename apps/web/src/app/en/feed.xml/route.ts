export const dynamic = 'force-dynamic';

export const GET = (request: Request) =>
  new Response(null, {
    status: 308,
    headers: {
      Location: `/feed.xml${new URL(request.url).search}`,
      'Cache-Control': 'public, max-age=86400',
    },
  });
