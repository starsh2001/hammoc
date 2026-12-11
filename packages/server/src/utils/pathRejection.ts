/**
 * RU-09.1.1 v2 #79: why a path was refused for a new project, carried as a reason code (and the
 * values it names) from projectService to whoever tells it — the REST controller in the
 * request's language, the MCP tools in English. One reason is never reported as another
 * ("invalid format" for a file path or a slug collision left the user with nothing to fix).
 */
import type { ValidatePathErrorCode, ValidatePathResponse } from '@hammoc/shared';

/** The server text of each reason. */
export const PATH_REJECTION_I18N_KEY: Record<ValidatePathErrorCode, string> = {
  INVALID_PATH_FORMAT: 'project.validation.invalidPathFormat',
  PATH_IS_FILE: 'project.validation.pathIsFile',
  PATH_SLUG_COLLISION: 'project.validation.pathSlugCollision',
  PATH_NOT_CREATABLE: 'project.validation.pathNotCreatable',
};

export interface PathRejection {
  code: ValidatePathErrorCode;
  params?: Record<string, string>;
}

/** A path refusal thrown by createProject: code `INVALID_PATH`, the reason in `pathRejection`. */
export interface InvalidPathError extends NodeJS.ErrnoException {
  pathRejection: PathRejection;
}

/** The refusal's fields on a ValidatePathResponse; `error` is the bare code, not shown text. */
export function pathRejectionFields(
  code: ValidatePathErrorCode,
  params?: Record<string, string>,
): Pick<ValidatePathResponse, 'error' | 'errorCode' | 'errorParams'> {
  return { error: code, errorCode: code, ...(params && { errorParams: params }) };
}

export function invalidPathError(code: ValidatePathErrorCode, params?: Record<string, string>): InvalidPathError {
  const error = new Error(`Path refused: ${code}${params ? ` ${JSON.stringify(params)}` : ''}`) as InvalidPathError;
  error.code = 'INVALID_PATH';
  error.pathRejection = { code, ...(params && { params }) };
  return error;
}

/** The reason a thrown error carries, when it is a path refusal. */
export function pathRejectionOf(err: unknown): PathRejection | undefined {
  return (err as Partial<InvalidPathError> | null)?.pathRejection;
}
