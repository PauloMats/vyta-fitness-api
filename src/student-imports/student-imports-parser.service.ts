import { Injectable, UnprocessableEntityException } from '@nestjs/common';
import { StudentImportSourcePlatform } from '@prisma/client';
import pdfParse from 'pdf-parse';
import { inflateRawSync } from 'node:zlib';
import { PrismaService } from '../prisma/prisma.service';
import {
  ImportField,
  StudentImportExercisePreview,
  StudentImportIssuePayload,
  StudentImportMappingSummary,
  StudentImportParsedData,
} from './student-imports.types';

type ParsedExerciseLine = {
  rawExerciseName: string;
  sets: number | null;
  reps: string | null;
  restSeconds: number | null;
  notes: string | null;
};

type ParsedWorkoutDay = {
  order: number;
  weekDay: number | null;
  title: string;
  focus: string;
  estimatedMinutes: number | null;
  exercises: ParsedExerciseLine[];
};

const DOCX_TEXT_PARTS = ['word/document.xml', 'word/footnotes.xml', 'word/endnotes.xml'];
// Limite descompactado por parte: barra zip bombs sem afetar planos de treino reais.
const MAX_DOCX_PART_BYTES = 10 * 1024 * 1024;

@Injectable()
export class StudentImportsParserService {
  constructor(private readonly prisma: PrismaService) {}

  async parse(
    buffer: Buffer,
    fileName: string,
    requestedSource?: StudentImportSourcePlatform,
    mimetype?: string,
  ) {
    const rawExtractedText = await this.extractText(buffer, fileName, mimetype);
    if (!rawExtractedText) {
      throw new UnprocessableEntityException('Could not extract readable text from the document');
    }

    const sourcePlatform = requestedSource ?? StudentImportSourcePlatform.GENERIC_PDF;
    const lines = this.toLines(rawExtractedText);
    const student = this.extractStudent(lines, rawExtractedText);
    const assessment = this.extractAssessment(lines, rawExtractedText, student);
    const parsedWorkoutDays = this.extractWorkoutDays(lines);
    const exerciseMatches = await this.matchExercises(parsedWorkoutDays.flatMap((day) => day.exercises));
    const workoutPlan = this.buildWorkoutPlan(lines, parsedWorkoutDays, exerciseMatches);
    const issues = this.buildIssues(student, assessment, workoutPlan, exerciseMatches);
    const summary = this.buildSummary(student, assessment, exerciseMatches);

    return {
      sourcePlatform,
      rawExtractedText,
      parsedData: {
        student,
        assessment,
        workoutPlan,
      } satisfies StudentImportParsedData,
      mappingSummary: {
        issues,
        summary,
      } satisfies StudentImportMappingSummary,
      exerciseMatches,
      detectedSourceHint: this.detectSourceHint(fileName, rawExtractedText),
    };
  }

  private async extractText(buffer: Buffer, fileName: string, mimetype?: string) {
    const lowerFileName = fileName.toLowerCase();
    const isDocx =
      mimetype === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
      lowerFileName.endsWith('.docx');

    if (isDocx) {
      return this.extractDocxText(buffer).trim();
    }

    const textResult = await pdfParse(buffer);
    return textResult.text?.trim() ?? '';
  }

  private toLines(rawText: string) {
    return rawText
      .split(/\r?\n/)
      .map((line) => line.replace(/\s+/g, ' ').trim())
      .filter(Boolean);
  }

  private extractStudent(lines: string[], rawText: string): StudentImportParsedData['student'] {
    const fullName = this.findLineValue(lines, [/^aluno[:\s-]+(.+)$/i, /^nome[:\s-]+(.+)$/i]);
    const birthDate = this.findDateValue(lines, [/^data de nascimento[:\s-]+(.+)$/i, /^nascimento[:\s-]+(.+)$/i]);
    const currentWeightKg = this.findNumericValue(lines, [/(?:peso atual|peso|weight)[:\s-]+(\d{2,3}(?:[.,]\d{1,2})?)/i]);
    const currentHeightCm = this.findNumericValue(lines, [/(?:altura|height)[:\s-]+(\d{2,3}(?:[.,]\d{1,2})?)/i]);
    const targetWeightKg = this.findNumericValue(lines, [/(?:meta de peso|peso alvo|target weight)[:\s-]+(\d{2,3}(?:[.,]\d{1,2})?)/i]);
    const limitations = this.findLineValue(lines, [/(?:limita[cç][aã]o(?:es)?|restri[cç][aã]o(?:es)?|les[oõ]es)[:\s-]+(.+)$/i]);
    const notes = this.findLineValue(lines, [/^(?:observa[cç][oõ]es|obs)[:\s-]+(.+)$/i]);
    const email = rawText.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i)?.[0] ?? null;
    const phone = rawText.match(/(?:\+55\s?)?(?:\(?\d{2}\)?\s?)?(?:9?\d{4})-?\d{4}/)?.[0] ?? null;

    return {
      fullName: this.field(fullName.value, fullName.confidence, fullName.sourceText),
      email: this.field(email, email ? 0.93 : 0, email ?? undefined),
      phone: this.field(phone, phone ? 0.86 : 0, phone ?? undefined),
      birthDate: this.field(birthDate.value, birthDate.confidence, birthDate.sourceText),
      currentWeightKg: this.field(currentWeightKg.value, currentWeightKg.confidence, currentWeightKg.sourceText),
      currentHeightCm: this.field(currentHeightCm.value, currentHeightCm.confidence, currentHeightCm.sourceText),
      targetWeightKg: this.field(targetWeightKg.value, targetWeightKg.confidence, targetWeightKg.sourceText),
      limitations: this.field(limitations.value, limitations.confidence, limitations.sourceText),
      notes: this.field(notes.value, notes.confidence, notes.sourceText),
    };
  }

  private extractAssessment(
    lines: string[],
    rawText: string,
    student: StudentImportParsedData['student'],
  ): StudentImportParsedData['assessment'] {
    const assessmentDate = this.findDateValue(lines, [
      /(?:data da avalia[cç][aã]o|avalia[cç][aã]o em|assessment date)[:\s-]+(.+)$/i,
      /(?:data)[:\s-]+(\d{2}\/\d{2}\/\d{4})$/i,
    ]);
    const restingHeartRate = this.findNumericValue(lines, [/(?:fc repouso|resting heart rate)[:\s-]+(\d{2,3})/i]);
    const systolicBp = this.findNumericValue(lines, [/press[aã]o[:\s-]+(\d{2,3})\s*\/\s*\d{2,3}/i]);
    const diastolicBp = this.findNumericValue(lines, [/press[aã]o[:\s-]+\d{2,3}\s*\/\s*(\d{2,3})/i]);
    const bodyFatPercent = this.findNumericValue(lines, [/(?:% gordura|gordura corporal|body fat)[:\s-]+(\d{1,2}(?:[.,]\d{1,2})?)/i]);
    const leanMassKg = this.findNumericValue(lines, [/(?:massa magra|lean mass)[:\s-]+(\d{2,3}(?:[.,]\d{1,2})?)/i]);

    return {
      assessmentDate: this.field(assessmentDate.value, assessmentDate.confidence, assessmentDate.sourceText),
      assessmentType: this.field('INITIAL', assessmentDate.value ? 0.65 : 0.3, assessmentDate.sourceText),
      vitals: {
        weightKg: student.currentWeightKg,
        heightCm: student.currentHeightCm,
        bmi: this.field(
          this.calculateBmi(student.currentWeightKg.value, student.currentHeightCm.value),
          student.currentWeightKg.value && student.currentHeightCm.value ? 0.75 : 0,
          rawText.includes('IMC') ? 'IMC calculado a partir de peso e altura' : undefined,
        ),
        restingHeartRate: this.field(restingHeartRate.value, restingHeartRate.confidence, restingHeartRate.sourceText),
        systolicBp: this.field(systolicBp.value, systolicBp.confidence, systolicBp.sourceText),
        diastolicBp: this.field(diastolicBp.value, diastolicBp.confidence, diastolicBp.sourceText),
      },
      circumferences: this.extractCircumferences(lines),
      skinfolds: this.extractSkinfolds(lines),
      bodyComposition:
        bodyFatPercent.value || leanMassKg.value
          ? {
              method: 'MANUAL',
              bodyFatPercent: bodyFatPercent.value,
              leanMassKg: leanMassKg.value,
              confidence: Math.max(bodyFatPercent.confidence, leanMassKg.confidence),
            }
          : undefined,
    };
  }

  private buildWorkoutPlan(
    lines: string[],
    parsedDays: ParsedWorkoutDay[],
    exerciseMatches: StudentImportExercisePreview[],
  ): StudentImportParsedData['workoutPlan'] {
    const title = this.findLineValue(lines, [
      /(?:plano de treino|treino|programa)[:\s-]+(.+)$/i,
      /^(treino [a-z0-9][^:]*)$/i,
    ]);
    const goal = this.findLineValue(lines, [/(?:objetivo|goal)[:\s-]+(.+)$/i]);
    const matchQueue = [...exerciseMatches];
    const days = parsedDays
      .filter((day) => day.exercises.length > 0)
      .map((day) => ({
        order: day.order,
        weekDay: day.weekDay,
        title: day.title,
        focus: day.focus || goal.value || 'Plano importado de documento',
        estimatedMinutes: day.estimatedMinutes,
        exercises: day.exercises.map(() => matchQueue.shift()).filter(Boolean) as StudentImportExercisePreview[],
      }));

    return {
      title: this.field(
        title.value ?? (exerciseMatches.length ? 'Treino importado' : null),
        title.value ? 0.86 : 0.4,
        title.sourceText,
      ),
      goal: this.field(goal.value, goal.confidence, goal.sourceText),
      days,
    };
  }

  private async matchExercises(parsedExercises: ParsedExerciseLine[]): Promise<StudentImportExercisePreview[]> {
    if (!parsedExercises.length) {
      return [];
    }

    const library = await this.prisma.exerciseLibrary.findMany({
      where: { isActive: true },
      select: {
        id: true,
        name: true,
        originalName: true,
        slug: true,
        aliases: true,
      },
    });

    return parsedExercises.map((exercise) => {
      const normalized = this.normalize(exercise.rawExerciseName);
      let bestMatch: { id: string; name: string } | null = null;
      let bestScore = 0;

      for (const candidate of library) {
        // So nomes identificam o exercicio. Musculo, equipamento e tags sao
        // compartilhados por dezenas deles ("barra" casaria com todos).
        const names = [
          candidate.name,
          candidate.originalName ?? '',
          candidate.slug.replace(/-/g, ' '),
          ...candidate.aliases,
        ]
          .map((value) => this.normalize(value))
          .filter(Boolean);

        const score = this.scoreName(normalized, names);
        if (score > bestScore) {
          bestScore = score;
          bestMatch = { id: candidate.id, name: candidate.name };
        }
      }

      const status = bestScore >= 0.9 ? 'AUTO_MATCHED' : bestScore >= 0.62 ? 'MANUAL_REVIEW' : 'UNMATCHED';

      return {
        rawExerciseName: exercise.rawExerciseName,
        matchedExerciseLibraryId: status === 'UNMATCHED' ? null : bestMatch?.id ?? null,
        matchedExerciseName: status === 'UNMATCHED' ? null : bestMatch?.name ?? null,
        confidence: Number(bestScore.toFixed(3)),
        status,
        sets: exercise.sets,
        reps: exercise.reps,
        restSeconds: exercise.restSeconds,
        notes: exercise.notes,
      };
    });
  }

  private buildIssues(
    student: StudentImportParsedData['student'],
    assessment: StudentImportParsedData['assessment'],
    workoutPlan: StudentImportParsedData['workoutPlan'],
    exerciseMatches: StudentImportExercisePreview[],
  ): StudentImportIssuePayload[] {
    const issues: StudentImportIssuePayload[] = [];

    if (!student.fullName.value) {
      issues.push({
        fieldPath: 'student.fullName',
        severity: 'ERROR',
        message: 'Nome do aluno nao foi identificado com confianca suficiente.',
      });
    }

    if (!student.email.value) {
      issues.push({
        fieldPath: 'student.email',
        severity: 'WARNING',
        message: 'Email nao foi encontrado no documento. O treinador pode completar manualmente.',
      });
    }

    if (!assessment.vitals.weightKg.value) {
      issues.push({
        fieldPath: 'assessment.vitals.weightKg',
        severity: 'WARNING',
        message: 'Peso nao foi identificado no documento.',
      });
    }

    if (!workoutPlan.days.length) {
      issues.push({
        fieldPath: 'workoutPlan.days',
        severity: 'INFO',
        message: 'Nenhum bloco de treino foi reconhecido automaticamente.',
      });
    }

    for (const exercise of exerciseMatches.filter((item) => item.status !== 'AUTO_MATCHED')) {
      issues.push({
        fieldPath: `workoutPlan.exercises.${exercise.rawExerciseName}`,
        severity: exercise.status === 'UNMATCHED' ? 'ERROR' : 'WARNING',
        message:
          exercise.status === 'UNMATCHED'
            ? `Exercicio "${exercise.rawExerciseName}" nao foi encontrado na biblioteca do VYTA.`
            : `Exercicio "${exercise.rawExerciseName}" requer revisao manual antes da confirmacao.`,
      });
    }

    return issues;
  }

  private buildSummary(
    student: StudentImportParsedData['student'],
    assessment: StudentImportParsedData['assessment'],
    exerciseMatches: StudentImportExercisePreview[],
  ) {
    const fields = [...Object.values(student), assessment.assessmentDate, assessment.assessmentType, ...Object.values(assessment.vitals)];
    const recognizedFields = fields.filter((field) => field.value !== null).length;
    return {
      recognizedFields,
      pendingFields: fields.length - recognizedFields,
      autoMatchedExercises: exerciseMatches.filter((item) => item.status === 'AUTO_MATCHED').length,
      manualReviewExercises: exerciseMatches.filter((item) => item.status === 'MANUAL_REVIEW').length,
      unmatchedExercises: exerciseMatches.filter((item) => item.status === 'UNMATCHED').length,
    };
  }

  private extractWorkoutDays(lines: string[]): ParsedWorkoutDay[] {
    const days: ParsedWorkoutDay[] = [];
    let currentDay: ParsedWorkoutDay | null = null;

    for (const line of lines) {
      const heading = this.parseWorkoutHeading(line, days.length + 1);
      if (heading) {
        currentDay = heading;
        days.push(currentDay);
        continue;
      }

      const exercise = this.parseExerciseLine(line);
      if (!exercise) {
        continue;
      }

      if (!currentDay) {
        currentDay = {
          order: 1,
          weekDay: null,
          title: 'Treino importado',
          focus: 'Plano importado de documento',
          estimatedMinutes: null,
          exercises: [],
        };
        days.push(currentDay);
      }

      currentDay.exercises.push(exercise);
    }

    return days;
  }

  private parseWorkoutHeading(line: string, order: number): ParsedWorkoutDay | null {
    const normalized = this.normalize(line);
    const weekDays: Array<{ weekDay: number; pattern: RegExp; label: string }> = [
      { weekDay: 1, pattern: /\bsegunda\b|\bseg\b/, label: 'Segunda-feira' },
      { weekDay: 2, pattern: /\bterca\b|\bterça\b|\bter\b/, label: 'Terca-feira' },
      { weekDay: 3, pattern: /\bquarta\b|\bqua\b/, label: 'Quarta-feira' },
      { weekDay: 4, pattern: /\bquinta\b|\bqui\b/, label: 'Quinta-feira' },
      { weekDay: 5, pattern: /\bsexta\b|\bsex\b/, label: 'Sexta-feira' },
      { weekDay: 6, pattern: /\bsabado\b|\bsábado\b|\bsab\b/, label: 'Sabado' },
      { weekDay: 7, pattern: /\bdomingo\b|\bdom\b/, label: 'Domingo' },
    ];
    const isWorkoutLabel = /^(treino|dia|sessao|sessão)\s+([a-z0-9]|superior|inferior|full|push|pull|legs)\b/i.test(line);
    const weekDay = weekDays.find((item) => item.pattern.test(normalized));
    const hasExercisePrescription = /\d{1,2}\s*(?:x|series?|s[eé]ries)\s*\d/i.test(line);

    if ((!isWorkoutLabel && !weekDay) || hasExercisePrescription) {
      return null;
    }

    return {
      order,
      weekDay: weekDay?.weekDay ?? null,
      title: line.replace(/[:\-–—]\s*$/, '').trim() || weekDay?.label || `Dia ${order}`,
      focus: weekDay?.label ?? 'Plano importado de documento',
      estimatedMinutes: this.extractEstimatedMinutes(line),
      exercises: [],
    };
  }

  private parseExerciseLine(line: string): ParsedExerciseLine | null {
    const cleaned = line.replace(/^[•*\-\d.)\s]+/, '').trim();
    const lower = cleaned.toLowerCase();
    const blockedPrefixes = [
      'aluno',
      'nome',
      'email',
      'telefone',
      'objetivo',
      'observacao',
      'observações',
      'data',
      'peso',
      'altura',
      'descanso',
      'aquecimento',
    ];

    if (cleaned.length < 6 || blockedPrefixes.some((prefix) => lower.startsWith(`${prefix}:`))) {
      return null;
    }

    const compactMatch = cleaned.match(
      /^(?<name>[A-Za-zÀ-ÿ0-9\s()\/,+.-]{3,}?)\s*(?:[-:–—]\s*)?(?<sets>\d{1,2})\s*(?:x|×)\s*(?<reps>[\dA-Za-zÀ-ÿ/-]+)(?:\s*(?:[-/|–—]\s*|\s+)(?<rest>\d{2,3})\s*(?:s|seg|sec|seconds?)?)?/i,
    );
    const seriesMatch =
      compactMatch ??
      cleaned.match(
        /^(?<name>[A-Za-zÀ-ÿ0-9\s()\/,+.-]{3,}?)\s*(?:[-:–—]\s*)?(?<sets>\d{1,2})\s*s[eé]ries?\s*(?:de)?\s*(?<reps>[\dA-Za-zÀ-ÿ/-]+)(?:.*?(?<rest>\d{2,3})\s*(?:s|seg|sec|seconds?))?/i,
      );

    if (!seriesMatch?.groups?.name) {
      return null;
    }

    const rawExerciseName = seriesMatch.groups.name.replace(/\s+/g, ' ').trim();
    const normalizedName = this.normalize(rawExerciseName);
    if (normalizedName.split(' ').length === 1 && normalizedName.length < 4) {
      return null;
    }

    return {
      rawExerciseName,
      sets: Number(seriesMatch.groups.sets ?? '') || null,
      reps: seriesMatch.groups.reps?.trim() ?? null,
      restSeconds: Number(seriesMatch.groups.rest ?? '') || null,
      notes: this.extractExerciseNotes(cleaned),
    };
  }

  private extractCircumferences(lines: string[]) {
    const definitions = [
      { kind: 'WAIST', regex: /(?:cintura|waist)[:\s-]+(\d{2,3}(?:[.,]\d{1,2})?)/i },
      { kind: 'HIP', regex: /(?:quadril|hip)[:\s-]+(\d{2,3}(?:[.,]\d{1,2})?)/i },
      { kind: 'CHEST', regex: /(?:peito|chest|torax)[:\s-]+(\d{2,3}(?:[.,]\d{1,2})?)/i },
      { kind: 'THIGH', regex: /(?:coxa|thigh)[:\s-]+(\d{2,3}(?:[.,]\d{1,2})?)/i },
      { kind: 'ARM', regex: /(?:bra[cç]o|arm)[:\s-]+(\d{2,3}(?:[.,]\d{1,2})?)/i },
    ];

    return definitions
      .map((definition) => {
        const found = this.findNumericValue(lines, [definition.regex]);
        return { kind: definition.kind, side: 'NONE' as const, valueCm: found.value, confidence: found.confidence };
      })
      .filter((item) => item.valueCm !== null);
  }

  private extractSkinfolds(lines: string[]) {
    const definitions = [
      { kind: 'TRICEPS', regex: /(?:tr[ií]ceps)[:\s-]+(\d{1,2}(?:[.,]\d{1,2})?)/i },
      { kind: 'ABDOMINAL', regex: /(?:abdominal)[:\s-]+(\d{1,2}(?:[.,]\d{1,2})?)/i },
      { kind: 'THIGH', regex: /(?:coxa dobra|thigh skinfold|coxa)[:\s-]+(\d{1,2}(?:[.,]\d{1,2})?)/i },
    ];

    return definitions
      .map((definition) => {
        const found = this.findNumericValue(lines, [definition.regex]);
        return { kind: definition.kind, side: 'NONE' as const, valueMm: found.value, confidence: found.confidence };
      })
      .filter((item) => item.valueMm !== null);
  }

  private extractEstimatedMinutes(line: string) {
    const match = line.match(/(\d{2,3})\s*(?:min|minutos)/i);
    return match?.[1] ? Number(match[1]) : null;
  }

  private extractExerciseNotes(line: string) {
    const noteMatch = line.match(/(?:obs|nota|note)[:\s-]+(.+)$/i);
    return noteMatch?.[1]?.trim() ?? null;
  }

  private extractDocxText(buffer: Buffer) {
    const entries = this.readZipEntries(buffer);
    const documentParts = DOCX_TEXT_PARTS
      .map((name) => entries.get(name))
      .filter((entry): entry is Buffer => Boolean(entry));

    if (!documentParts.length) {
      throw new UnprocessableEntityException('Could not find readable DOCX document content');
    }

    return documentParts.map((entry) => this.xmlToText(entry.toString('utf8'))).join('\n').trim();
  }

  private readZipEntries(buffer: Buffer) {
    const entries = new Map<string, Buffer>();
    const endOfCentralDirectoryOffset = this.findZipEndOfCentralDirectory(buffer);

    if (endOfCentralDirectoryOffset < 0) {
      throw new UnprocessableEntityException('Invalid DOCX file');
    }

    const centralDirectorySize = buffer.readUInt32LE(endOfCentralDirectoryOffset + 12);
    const centralDirectoryOffset = buffer.readUInt32LE(endOfCentralDirectoryOffset + 16);
    if (
      centralDirectoryOffset < 0 ||
      centralDirectorySize < 0 ||
      centralDirectoryOffset + centralDirectorySize > buffer.length
    ) {
      throw new UnprocessableEntityException('Invalid DOCX central directory');
    }

    let cursor = centralDirectoryOffset;
    const end = centralDirectoryOffset + centralDirectorySize;

    while (cursor + 46 <= end && cursor + 46 <= buffer.length && buffer.readUInt32LE(cursor) === 0x02014b50) {
      const compressionMethod = buffer.readUInt16LE(cursor + 10);
      const compressedSize = buffer.readUInt32LE(cursor + 20);
      const fileNameLength = buffer.readUInt16LE(cursor + 28);
      const extraLength = buffer.readUInt16LE(cursor + 30);
      const commentLength = buffer.readUInt16LE(cursor + 32);
      const localHeaderOffset = buffer.readUInt32LE(cursor + 42);
      const fileNameEnd = cursor + 46 + fileNameLength;

      if (fileNameEnd > buffer.length || localHeaderOffset + 30 > buffer.length) {
        break;
      }

      const fileName = buffer.toString('utf8', cursor + 46, cursor + 46 + fileNameLength);
      if (buffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
        cursor += 46 + fileNameLength + extraLength + commentLength;
        continue;
      }

      const localFileNameLength = buffer.readUInt16LE(localHeaderOffset + 26);
      const localExtraLength = buffer.readUInt16LE(localHeaderOffset + 28);
      const dataStart = localHeaderOffset + 30 + localFileNameLength + localExtraLength;
      if (dataStart + compressedSize > buffer.length) {
        cursor += 46 + fileNameLength + extraLength + commentLength;
        continue;
      }

      const compressed = buffer.subarray(dataStart, dataStart + compressedSize);

      if (!DOCX_TEXT_PARTS.includes(fileName)) {
        cursor += 46 + fileNameLength + extraLength + commentLength;
        continue;
      }

      if (compressionMethod === 0) {
        entries.set(fileName, Buffer.from(compressed));
      } else if (compressionMethod === 8) {
        try {
          entries.set(fileName, inflateRawSync(compressed, { maxOutputLength: MAX_DOCX_PART_BYTES }));
        } catch {
          throw new UnprocessableEntityException('Could not decompress DOCX content');
        }
      }

      cursor += 46 + fileNameLength + extraLength + commentLength;
    }

    return entries;
  }

  private findZipEndOfCentralDirectory(buffer: Buffer) {
    if (buffer.length < 22) {
      return -1;
    }

    const signature = 0x06054b50;
    const minimumOffset = Math.max(0, buffer.length - 0xffff - 22);

    for (let offset = buffer.length - 22; offset >= minimumOffset; offset -= 1) {
      if (buffer.readUInt32LE(offset) === signature) {
        return offset;
      }
    }

    return -1;
  }

  private xmlToText(xml: string) {
    return xml
      .replace(/<w:tab\/>/g, '\t')
      .replace(/<w:br\/>/g, '\n')
      .replace(/<\/w:p>/g, '\n')
      .replace(/<[^>]+>/g, '')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n');
  }

  private detectSourceHint(fileName: string, rawText: string) {
    const content = `${fileName}\n${rawText}`.toLowerCase();
    return content.includes('treino') || content.includes('avalia')
      ? StudentImportSourcePlatform.GENERIC_PDF
      : StudentImportSourcePlatform.UNKNOWN;
  }

  private findLineValue(lines: string[], regexes: RegExp[]) {
    for (const line of lines) {
      for (const regex of regexes) {
        const match = line.match(regex);
        if (match?.[1]) {
          return { value: match[1].trim(), confidence: 0.9, sourceText: line };
        }
      }
    }

    return { value: null, confidence: 0, sourceText: undefined as string | undefined };
  }

  private findNumericValue(lines: string[], regexes: RegExp[]) {
    for (const line of lines) {
      for (const regex of regexes) {
        const match = line.match(regex);
        if (match?.[1]) {
          return {
            value: Number(match[1].replace(',', '.')),
            confidence: 0.88,
            sourceText: line,
          };
        }
      }
    }

    return { value: null, confidence: 0, sourceText: undefined as string | undefined };
  }

  private findDateValue(lines: string[], regexes: RegExp[]) {
    for (const line of lines) {
      for (const regex of regexes) {
        const match = line.match(regex);
        if (match?.[1]) {
          const iso = this.toIsoDate(match[1]);
          return { value: iso, confidence: iso ? 0.82 : 0, sourceText: line };
        }
      }
    }

    return { value: null, confidence: 0, sourceText: undefined as string | undefined };
  }

  private toIsoDate(raw: string) {
    const text = raw.trim();
    const ddmmyyyy = text.match(/(\d{2})\/(\d{2})\/(\d{4})/);
    if (ddmmyyyy) {
      const [, day, month, year] = ddmmyyyy;
      return `${year}-${month}-${day}`;
    }

    const parsed = new Date(text);
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString().slice(0, 10);
  }

  private field<T>(value: T | null, confidence: number, sourceText?: string): ImportField<T> {
    return {
      value,
      confidence: Number(confidence.toFixed(3)),
      sourceText,
      sourcePage: sourceText ? 1 : undefined,
      editable: true,
    };
  }

  private calculateBmi(weightKg: number | null, heightCm: number | null) {
    if (!weightKg || !heightCm) {
      return null;
    }

    const heightMeters = heightCm / 100;
    return Number((weightKg / (heightMeters * heightMeters)).toFixed(2));
  }

  private normalize(value: string) {
    return value
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
  }

  private scoreName(raw: string, candidates: string[]) {
    if (!raw) {
      return 0;
    }

    let best = 0;
    const rawTokens = new Set(raw.split(' ').filter(Boolean));
    const rawCompact = raw.replace(/\s+/g, '');

    for (const candidate of candidates) {
      if (!candidate) {
        continue;
      }

      const candidateCompact = candidate.replace(/\s+/g, '');

      if (candidate === raw) {
        return 1;
      }

      if (candidateCompact === rawCompact) {
        best = Math.max(best, 0.98);
      }

      if (candidate.includes(raw) || raw.includes(candidate)) {
        best = Math.max(best, 0.84);
      }

      const candidateTokens = new Set(candidate.split(' ').filter(Boolean));
      const overlap = [...rawTokens].filter((token) => candidateTokens.has(token)).length;
      const union = new Set([...rawTokens, ...candidateTokens]).size;
      if (union > 0) {
        best = Math.max(best, overlap / union);
      }

      best = Math.max(best, this.normalizedEditSimilarity(rawCompact, candidateCompact) * 0.9);
    }

    return best;
  }

  private normalizedEditSimilarity(left: string, right: string) {
    if (!left || !right) {
      return 0;
    }

    const distance = this.levenshteinDistance(left, right);
    return 1 - distance / Math.max(left.length, right.length);
  }

  private levenshteinDistance(left: string, right: string) {
    const previous = Array.from({ length: right.length + 1 }, (_, index) => index);
    const current = Array.from({ length: right.length + 1 }, () => 0);

    for (let leftIndex = 1; leftIndex <= left.length; leftIndex += 1) {
      current[0] = leftIndex;

      for (let rightIndex = 1; rightIndex <= right.length; rightIndex += 1) {
        const substitutionCost = left[leftIndex - 1] === right[rightIndex - 1] ? 0 : 1;
        current[rightIndex] = Math.min(
          previous[rightIndex] + 1,
          current[rightIndex - 1] + 1,
          previous[rightIndex - 1] + substitutionCost,
        );
      }

      for (let index = 0; index < previous.length; index += 1) {
        previous[index] = current[index];
      }
    }

    return previous[right.length];
  }
}
