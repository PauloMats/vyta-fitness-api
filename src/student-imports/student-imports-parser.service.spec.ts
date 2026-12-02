import { deflateRawSync } from 'node:zlib';
import { StudentImportsParserService } from './student-imports-parser.service';

function docx(xml: string) {
  const name = Buffer.from('word/document.xml');
  const data = deflateRawSync(Buffer.from(xml));
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt16LE(name.length, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt32LE(46 + name.length, 12);
  end.writeUInt32LE(30 + name.length + data.length, 16);
  return Buffer.concat([local, name, data, central, name, end]);
}

const exercise = (id: string, name: string) => ({
  id,
  name,
  originalName: null,
  slug: id,
  aliases: [],
  muscleGroup: 'Peito',
  equipment: 'Barra',
  primaryMuscles: ['Peito'],
  secondaryMuscles: [],
  equipmentList: ['Barra'],
  tags: ['barra'],
});

describe('StudentImportsParserService', () => {
  const prisma = {
    exerciseLibrary: {
      findMany: jest
        .fn()
        .mockResolvedValue([exercise('remada', 'Remada curvada'), exercise('supino', 'Supino reto')]),
    },
  };
  const service = new StudentImportsParserService(prisma as never);

  it('matches by exercise name, not by shared equipment', async () => {
    const xml = '<w:p><w:t>Treino A</w:t></w:p><w:p><w:t>Supino reto barra 4x10</w:t></w:p>';
    const result = await service.parse(docx(xml), 'treino.docx');

    expect(JSON.stringify(result)).toContain('supino');
    expect(JSON.stringify(result)).not.toContain('"remada"');
  });

  it('rejects a DOCX that expands beyond the size limit', async () => {
    await expect(service.parse(docx('a'.repeat(11 * 1024 * 1024)), 'bomb.docx')).rejects.toThrow(
      'Could not decompress DOCX content',
    );
  });
});
