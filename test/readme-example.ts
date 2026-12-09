// The README's examples, type-checked by `npm run typecheck` (never run).
import { NotFoundError, WebTranslateIt } from '../src/index.js';
import { pushFile, sync } from '../src/sync.js';

export async function readmeExample(): Promise<void> {
  const client = new WebTranslateIt({ token: process.env.WTI_TOKEN! });

  for await (const project of client.paginate(client.projects.listProjects, {})) {
    console.log(project.id, project.name, project.sourceLocaleCode);
  }

  const projectId = 1234;

  const { data: [file] } = await client.files.listFiles({ projectId, path: 'config/locales/en.yml' });
  const fileImport = await pushFile(client, projectId, file!.id, 'en', 'config/locales/en.yml');
  console.log(`${fileImport.segmentsCreated} new segments`);

  const summary = await sync(client, projectId, '.', { locales: ['fr', 'de'] });
  console.log(summary.downloaded, summary.unchanged, summary.skipped);

  const token = await client.tokens.getToken();
  console.log(token.scope);
  const { data: languages } = await client.locales.listLocales({ projectId });
  console.log(languages.map((l) => l.code));
  const segment = await client.segments.createSegment({ projectId, segmentCreate: { key: 'home.title' } });
  await client.translations.setTranslation({
    projectId, segmentId: segment.id, localeCode: 'fr', translationWrite: { text: 'Accueil' },
  });

  try {
    await client.segments.deleteSegment({ projectId, segmentId: 42 });
  } catch (error) {
    if (error instanceof NotFoundError) console.log('Already gone', error.requestId);
    else throw error;
  }
}
