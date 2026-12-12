import ts from 'typescript';
import type { GenerationOptions } from '../types';
import { getSchemaNameFromRef } from '../utils/schema-ref';

/**
 * 轉換類型名稱為大駝峰命名
 */
const toPascalCase = (name: string): string => {
  return name.charAt(0).toUpperCase() + name.slice(1);
};

/**
 * 重新命名 TypeScript 節點中的標識符
 */
function renameIdentifier(node: ts.Node, oldName: string, newName: string): ts.Node {
  return ts.transform(node, [
    context => rootNode => ts.visitNode(rootNode, function visit(node): ts.Node {
      if (ts.isIdentifier(node) && node.text === oldName) {
        return ts.factory.createIdentifier(newName);
      }
      return ts.visitEachChild(node, visit, context);
    })
  ]).transformed[0];
}

/**
 * 將節點中引用到 shared schema 的標識符加上 Schema. 前綴
 * 例如: TaskDto → Schema.TaskDto（如果 TaskDto 是 shared schema）
 */
function prefixSharedSchemaRefs(
  node: ts.Node,
  allSchemaNames: Set<string>,
  localSchemaNames: Set<string>,
  declarationName: string
): ts.Node {
  // 建立需要加前綴的 schema 名稱集合（shared = all - local）
  const sharedNames = new Set<string>();
  for (const name of allSchemaNames) {
    if (!localSchemaNames.has(name)) {
      sharedNames.add(toPascalCase(name));
    }
  }

  return ts.transform(node, [
    context => rootNode => ts.visitNode(rootNode, function visit(node): ts.Node {
      // 對於類型引用中的標識符，如果是 shared schema 名稱，加上 Schema. 前綴
      if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName)) {
        const name = node.typeName.text;
        if (sharedNames.has(name) && name !== declarationName) {
          const qualifiedName = ts.factory.createQualifiedName(
            ts.factory.createIdentifier('Schema'),
            ts.factory.createIdentifier(name)
          );
          return ts.factory.createTypeReferenceNode(qualifiedName, node.typeArguments);
        }
      }
      return ts.visitEachChild(node, visit, context);
    })
  ]).transformed[0];
}

export interface EndpointInfo {
  operationName: string;
  argTypeName: string;
  responseTypeName: string;
  isQuery: boolean;
  verb: string;
  path: string;
  queryKeyName: string;
  queryParams: any[];
  pathParams: any[];
  isVoidArg: boolean;
  summary: string;
}

/**
 * 判斷 TypeAliasDeclaration 是否為 string literal union（即 OpenAPI enum）
 */
function isStringEnumType(node: ts.TypeAliasDeclaration): string[] | null {
  if (!ts.isUnionTypeNode(node.type)) return null;

  const members: string[] = [];
  for (const member of node.type.types) {
    if (ts.isLiteralTypeNode(member) && ts.isStringLiteral(member.literal)) {
      members.push(member.literal.text);
    } else {
      return null;
    }
  }
  return members.length > 0 ? members : null;
}

/**
 * 將 string union type 轉換為 enum 宣告字串
 */
function generateEnumDeclaration(name: string, members: string[]): string {
  const enumMembers = members.map(value => {
    const key = value.charAt(0).toUpperCase() + value.slice(1);
    return `  ${key} = "${value}"`;
  });
  return `export enum ${name} {\n${enumMembers.join(',\n')}\n}`;
}

/**
 * Group-local schema 類型生成選項
 */
export interface LocalSchemaOptions {
  /** 此 group 專屬的 schema interfaces（會直接生成在 types.ts 中） */
  localSchemaInterfaces?: Record<string, ts.InterfaceDeclaration | ts.TypeAliasDeclaration>;
  /** 此 group 專屬的 schema 名稱集合（用於判斷引用時使用本地名稱還是 Schema.*） */
  localSchemaNames?: Set<string>;
}

export function generateTypesFile(
  endpointInfos: EndpointInfo[],
  _options: GenerationOptions,
  schemaInterfaces?: Record<string, ts.InterfaceDeclaration | ts.TypeAliasDeclaration>,
  operationDefinitions?: any[],
  localSchemaOptions?: LocalSchemaOptions,
  schemaAliasMap: Record<string, string> = {}
) {
  const localSchemaNames = localSchemaOptions?.localSchemaNames ?? new Set<string>();
  const localSchemaInterfaces = localSchemaOptions?.localSchemaInterfaces ?? {};

  // 創建 schema 類型名稱映射表 - 使用實際生成的類型名稱
  const schemaTypeMap: Record<string, string> = {};

  if (schemaInterfaces) {
    Object.keys(schemaInterfaces).forEach(actualTypeName => {
      // 直接使用實際生成的類型名稱，不進行轉換
      // 這確保了 types.ts 中的引用與 schema.ts 中的定義完全一致
      schemaTypeMap[actualTypeName] = actualTypeName;

      // 為了兼容 OpenAPI 中可能存在的不同命名方式，添加常見的映射
      // 例如：TokenResponseVO -> TokenResponseVo
      if (actualTypeName.endsWith('Vo')) {
        const openApiName = actualTypeName.slice(0, -2) + 'VO';
        schemaTypeMap[openApiName] = actualTypeName;
      }
      if (actualTypeName.endsWith('Dto')) {
        const openApiName = actualTypeName.slice(0, -3) + 'DTO';
        schemaTypeMap[openApiName] = actualTypeName;
      }
    });
  }

  // schema key 與 alias 名稱不同時（例如 `Ad-Link` → `AdLink`），以 oazapfts 實際登記的名稱為準
  Object.assign(schemaTypeMap, schemaAliasMap);


  // 收集所有需要的類型定義
  const typeDefinitions: string[] = [];

  // 生成 group-local schema 類型定義（原本在 schema.ts，現在移到此 group 的 types.ts）
  if (Object.keys(localSchemaInterfaces).length > 0) {
    const printer = ts.createPrinter({ newLine: ts.NewLineKind.LineFeed });
    const resultFile = ts.createSourceFile('types.ts', '', ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
    const localTypeDefs: string[] = [];

    // 建立所有 schema 名稱集合（用於判斷哪些引用需要加 Schema. 前綴）
    const allSchemaNameSet = new Set(schemaInterfaces ? Object.keys(schemaInterfaces) : []);

    for (const [originalName, node] of Object.entries(localSchemaInterfaces)) {
      const pascalCaseName = toPascalCase(originalName);

      // 偵測 string union type 並轉換為 enum
      if (ts.isTypeAliasDeclaration(node)) {
        const enumMembers = isStringEnumType(node);
        if (enumMembers) {
          localTypeDefs.push(generateEnumDeclaration(pascalCaseName, enumMembers));
          continue;
        }
      }

      // 重新命名節點中的宣告名稱
      let transformedNode = renameIdentifier(node, originalName, pascalCaseName);
      // 將引用到 shared schema 的標識符加上 Schema. 前綴
      transformedNode = prefixSharedSchemaRefs(transformedNode, allSchemaNameSet, localSchemaNames, pascalCaseName);
      const printed = printer.printNode(ts.EmitHint.Unspecified, transformedNode, resultFile);
      localTypeDefs.push(printed);
    }

    if (localTypeDefs.length > 0) {
      typeDefinitions.push(localTypeDefs.join('\n'));
    }
  }

  // 無論是否有 schema，都要生成 endpoint 特定的 Req/Res 類型
  const endpointTypes: string[] = [];

  // 為每個端點生成 Req/Res 類型
  endpointInfos.forEach(endpoint => {
    // 使用 endpoint 中提供的準確類型名稱
    const reqTypeName = endpoint.argTypeName;
    const resTypeName = endpoint.responseTypeName;

    // 生成 Request 類型（總是生成）
    if (reqTypeName) {
      const requestTypeContent = generateRequestTypeContent(endpoint, operationDefinitions, schemaTypeMap, localSchemaNames);
      if (requestTypeContent.trim() === '') {
        // 如果沒有實際內容，使用 void
        endpointTypes.push(
          `export type ${reqTypeName} = void;`,
          ``
        );
      } else {
        // 有實際內容，使用 type 定義
        endpointTypes.push(
          `export type ${reqTypeName} = {`,
          requestTypeContent,
          `};`,
          ``
        );
      }
    }

    // 生成 Response 類型（總是生成）
    if (resTypeName) {
      const responseTypeResult = generateResponseTypeContent(endpoint, operationDefinitions, schemaTypeMap, localSchemaNames);
      if (responseTypeResult.content.trim() === '') {
        // 如果沒有實際內容，使用 void
        endpointTypes.push(
          `export type ${resTypeName} = void;`,
          ``
        );
      } else if (responseTypeResult.isDirectType) {
        // 直接類型引用（如 $ref、array、primitive），使用 type alias
        endpointTypes.push(
          `export type ${resTypeName} = ${responseTypeResult.content};`,
          ``
        );
      } else {
        // 有 object 屬性內容，使用 type 定義
        endpointTypes.push(
          `export type ${resTypeName} = {`,
          responseTypeResult.content,
          `};`,
          ``
        );
      }
    }
  });

  if (endpointTypes.length > 0) {
    typeDefinitions.push(endpointTypes.join('\n'));
  }

  // 如果沒有任何類型定義，至少添加一些基本說明
  if (typeDefinitions.length === 0) {
    typeDefinitions.push(
      `// 此檔案用於定義 API 相關的類型`,
      `// 類型定義會根據 OpenAPI Schema 自動生成`,
      ``
    );
  }

  const body = typeDefinitions.join('\n\n');

  // 只有實際引用到 Schema.* 時才引入 schema.ts
  // （不能只看是否存在非 local 的 schema：未被引用的 schema 不會寫入 schema.ts，
  //   全部 schema 都是 local 時 schema.ts 沒有任何 export）
  const usesSharedSchema = /(^|[^\w$.])Schema\./m.test(body);

  let importStatement = `/* eslint-disable */
// [Warning] Generated automatically - do not edit manually

`;
  if (usesSharedSchema) {
    importStatement += `import * as Schema from "../schema";\n`;
  }
  importStatement += '\n';

  return importStatement + body;
}

/**
 * 生成 Request 類型的內容
 */
function generateRequestTypeContent(endpoint: EndpointInfo, operationDefinitions?: any[], schemaTypeMap: Record<string, string> = {}, localSchemaNames: Set<string> = new Set()): string {
  const properties: string[] = [];

  // 如果有 query 參數
  if (endpoint.queryParams && endpoint.queryParams.length > 0) {
    endpoint.queryParams.forEach(param => {
      const optional = param.required ? '' : '?';
      const paramType = getTypeFromParameter(param, schemaTypeMap, localSchemaNames);
      properties.push(`  ${param.name}${optional}: ${paramType};`);
    });
  }

  // 如果有 path 參數
  if (endpoint.pathParams && endpoint.pathParams.length > 0) {
    endpoint.pathParams.forEach(param => {
      const optional = param.required ? '' : '?';
      const paramType = getTypeFromParameter(param, schemaTypeMap, localSchemaNames);
      properties.push(`  ${param.name}${optional}: ${paramType};`);
    });
  }

  // 如果有 request body（從 operationDefinitions 中獲取）
  const operationDef = operationDefinitions?.find(op => {
    // 嘗試多種匹配方式
    return op.operation?.operationId === endpoint.operationName ||
      op.operation?.operationId === endpoint.operationName.toLowerCase() ||
      // 也嘗試匹配 verb + path 組合
      (op.verb === endpoint.verb.toLowerCase() && op.path === endpoint.path);
  });

  if (operationDef?.operation?.requestBody) {
    const requestBody = operationDef.operation.requestBody;
    const content = requestBody.content;

    // 處理不同的 content types，優先使用 application/json，其次嘗試其他類型
    const jsonContent = content['application/json'] || content['*/*'];
    const formContent = content['multipart/form-data'] || content['application/x-www-form-urlencoded'];

    if (jsonContent?.schema) {
      const bodyType = getTypeFromSchema(jsonContent.schema, schemaTypeMap, 1, localSchemaNames);
      properties.push(`  body: ${bodyType};`);
    } else if (formContent?.schema) {
      const bodyType = getTypeFromSchema(formContent.schema, schemaTypeMap, 1, localSchemaNames);
      properties.push(`  body: ${bodyType};`);
    } else {
      // fallback 到第一個可用的 content-type
      const firstContent = Object.values(content)[0] as any;
      if (firstContent?.schema) {
        const bodyType = getTypeFromSchema(firstContent.schema, schemaTypeMap, 1, localSchemaNames);
        properties.push(`  body: ${bodyType};`);
      } else {
        properties.push(`  body?: any; // Request body from OpenAPI`);
      }
    }
  }

  // 如果沒有任何參數，返回空內容（將由調用方處理為 void）
  if (properties.length === 0) {
    return ''; // 返回空字串，讓調用方決定使用 void
  }

  return properties.join('\n');
}

interface ResponseTypeResult {
  content: string;
  /** true when content is a direct type (e.g. Schema.Pet, string[]) rather than object properties */
  isDirectType: boolean;
}

/**
 * 生成 Response 類型的內容
 */
function generateResponseTypeContent(endpoint: EndpointInfo, operationDefinitions?: any[], schemaTypeMap: Record<string, string> = {}, localSchemaNames: Set<string> = new Set()): ResponseTypeResult {
  // 嘗試從 operationDefinitions 中獲取響應結構
  const operationDef = operationDefinitions?.find(op => {
    // 嘗試多種匹配方式
    return op.operation?.operationId === endpoint.operationName ||
      op.operation?.operationId === endpoint.operationName.toLowerCase() ||
      // 也嘗試匹配 verb + path 組合
      (op.verb === endpoint.verb.toLowerCase() && op.path === endpoint.path);
  });

  if (operationDef?.operation?.responses) {
    // 檢查 200 響應
    const successResponse = operationDef.operation.responses['200'] ||
      operationDef.operation.responses['201'];

    if (successResponse?.content) {
      // 優先使用 application/json，其次嘗試其他 content-type（包括 */*）
      const jsonContent = successResponse.content['application/json'] ||
        successResponse.content['*/*'] ||
        Object.values(successResponse.content)[0]; // fallback 到第一個可用的 content-type

      if (jsonContent?.schema) {
        const schema = jsonContent.schema;

        // 如果 schema 是 $ref 引用、array、primitive，或帶有 oneOf / anyOf / allOf，直接使用 getTypeFromSchema
        // （組合型別若走下方的逐一展開屬性，會只保留 properties 而遺失組合的部分）
        const hasComposition = Boolean(schema.oneOf || schema.anyOf || schema.allOf);
        if (schema.$ref || schema.type !== 'object' || !schema.properties || hasComposition) {
          const directType = getTypeFromSchema(schema, schemaTypeMap, 0, localSchemaNames);
          if (directType && directType !== 'any') {
            return { content: directType, isDirectType: true };
          }
        }

        // 如果是有 properties 的 object，展開為屬性列表
        const responseProps = parseSchemaProperties(schema, schemaTypeMap, localSchemaNames);
        if (responseProps.length > 0) {
          return { content: responseProps.join('\n'), isDirectType: false };
        }
      }
    }
  }

  // 如果沒有響應定義，返回空內容（將由調用方處理為 void）
  return { content: '', isDirectType: false };
}

/**
 * 解析 OpenAPI schema 的 properties 並生成 TypeScript 屬性定義
 */
function parseSchemaProperties(schema: any, schemaTypeMap: Record<string, string> = {}, localSchemaNames: Set<string> = new Set()): string[] {
  const properties: string[] = [];

  if (schema.type === 'object' && schema.properties) {
    const required = schema.required || [];

    Object.entries(schema.properties).forEach(([propName, propSchema]: [string, any]) => {
      const isRequired = required.includes(propName);
      const optional = isRequired ? '' : '?';
      // indentLevel=1 因為屬性已經在類型定義內（有 2 個空格縮排）
      const propType = getTypeFromSchema(propSchema, schemaTypeMap, 1, localSchemaNames);

      // 如果屬性名包含特殊字符（如 -），需要加上引號
      const needsQuotes = /[^a-zA-Z0-9_$]/.test(propName);
      const quotedPropName = needsQuotes ? `"${propName}"` : propName;

      // 生成 JSDoc 註解
      if (propSchema.description) {
        properties.push(`  /** ${propSchema.description} */`);
      }
      properties.push(`  ${quotedPropName}${optional}: ${propType};`);
    });
  }

  return properties;
}

/**
 * 從 OpenAPI schema 獲取 TypeScript 類型
 * @param schema OpenAPI schema 定義
 * @param schemaTypeMap 類型名稱映射表
 * @param indentLevel 縮排層級，用於格式化內嵌物件
 */
export function getTypeFromSchema(schema: any, schemaTypeMap: Record<string, string> = {}, indentLevel: number = 0, localSchemaNames: Set<string> = new Set()): string {
  if (!schema) return 'any';

  // 處理 $ref 引用
  if (schema.$ref) {
    const originalTypeName = getSchemaNameFromRef(schema.$ref);
    if (originalTypeName !== null) {
      // 使用映射表查找實際的類型名稱，並轉換為大駝峰
      const actualTypeName = schemaTypeMap[originalTypeName] || originalTypeName;
      const pascalCaseTypeName = toPascalCase(actualTypeName);
      // 如果是 local schema，直接使用本地名稱；否則使用 Schema.TypeName
      // localSchemaNames 存的是 alias 名稱，需用 actualTypeName 比對
      const baseType = localSchemaNames.has(actualTypeName)
        ? pascalCaseTypeName
        : `Schema.${pascalCaseTypeName}`;
      // 處理 nullable
      return schema.nullable ? `${baseType} | null` : baseType;
    }
  }

  // 處理 oneOf / anyOf / allOf
  const compositionType = getCompositionType(schema, schemaTypeMap, indentLevel, localSchemaNames);
  if (compositionType !== null) {
    if (!schema.nullable) return compositionType;
    // 只有組合出 union / intersection 時才需要括號，單一型別（例如 allOf 只包一個 $ref）不加
    const needsParentheses = compositionType.includes('|') || compositionType.includes('&');
    return needsParentheses ? `(${compositionType}) | null` : `${compositionType} | null`;
  }

  let baseType: string;

  switch (schema.type) {
    case 'string':
      if (schema.enum) {
        baseType = schema.enum.map((val: string) => `"${val}"`).join(' | ');
      } else if (schema.format === 'binary') {
        // 處理檔案上傳：format: "binary" 應該對應 Blob 類型
        baseType = 'Blob';
      } else {
        baseType = 'string';
      }
      break;
    case 'number':
    case 'integer':
      baseType = 'number';
      break;
    case 'boolean':
      baseType = 'boolean';
      break;
    case 'array':
      const itemType = schema.items ? getTypeFromSchema(schema.items, schemaTypeMap, indentLevel, localSchemaNames) : 'any';
      // 元素是聯集（|）或最外層是交集（&）時要加括號，否則 [] 只套到最後一個成員
      const needsParentheses = itemType.includes('|') || hasTopLevelIntersection(itemType);
      baseType = needsParentheses ? `(${itemType})[]` : `${itemType}[]`;
      break;
    case 'object':
      if (schema.properties) {
        // 如果有具體的屬性定義，生成內聯對象類型（多行格式）
        const entries = Object.entries(schema.properties);

        // 如果沒有屬性但有 additionalProperties，生成 Record 類型
        if (entries.length === 0) {
          if (schema.additionalProperties) {
            const valueType = schema.additionalProperties === true
              ? 'any'
              : getTypeFromSchema(schema.additionalProperties, schemaTypeMap, indentLevel, localSchemaNames);
            baseType = `Record<string, ${valueType}>`;
          } else {
            baseType = '{}';
          }
        } else {
          // 計算下一層的縮排
          const nextIndent = '  '.repeat(indentLevel + 1);
          const currentIndent = '  '.repeat(indentLevel);

          const props: string[] = [];
          entries.forEach(([key, propSchema]: [string, any]) => {
            const required = schema.required || [];
            const optional = required.includes(key) ? '' : '?';
            const type = getTypeFromSchema(propSchema, schemaTypeMap, indentLevel + 1, localSchemaNames);

            // 如果屬性名包含特殊字符（如 -），需要加上引號
            const needsQuotes = /[^a-zA-Z0-9_$]/.test(key);
            const quotedKey = needsQuotes ? `"${key}"` : key;

            // 生成 JSDoc 註解
            if (propSchema.description) {
              props.push(`${nextIndent}/** ${propSchema.description} */`);
            }
            props.push(`${nextIndent}${quotedKey}${optional}: ${type};`);
          });

          baseType = `{\n${props.join('\n')}\n${currentIndent}}`;
        }
      } else if (schema.additionalProperties) {
        // 如果沒有 properties 但有 additionalProperties
        const valueType = schema.additionalProperties === true
          ? 'any'
          : getTypeFromSchema(schema.additionalProperties, schemaTypeMap, indentLevel, localSchemaNames);
        baseType = `Record<string, ${valueType}>`;
      } else {
        baseType = 'any';
      }
      break;
    default:
      baseType = 'any';
      break;
  }

  // 處理 nullable
  return schema.nullable ? `${baseType} | null` : baseType;
}

/**
 * 型別字串的最外層是不是交集（`A & B`）；物件、括號、泛型、字串裡的 & 不算
 * @param type 型別字串
 */
function hasTopLevelIntersection(type: string): boolean {
  let depth = 0;
  let quote: string | null = null;
  for (const char of type) {
    if (quote !== null) {
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") quote = char;
    else if ('{(<['.includes(char)) depth += 1;
    else if ('})>]'.includes(char)) depth -= 1;
    else if (char === '&' && depth === 0) return true;
  }
  return false;
}

/**
 * 處理 oneOf / anyOf / allOf 組合型別
 *
 * - oneOf / anyOf → 各成員以 ` | ` 串成 union
 * - allOf → 各成員以 ` & ` 串成 intersection
 * - 與組合關鍵字並列的 properties（所有變體共用的基底欄位）會以 ` & ` 併入
 *
 * @returns 組合後的型別；schema 沒有任何組合關鍵字時回傳 null
 */
function getCompositionType(schema: any, schemaTypeMap: Record<string, string>, indentLevel: number, localSchemaNames: Set<string>): string | null {
  const { oneOf, anyOf, allOf, nullable: _nullable, ...baseSchema } = schema;
  const toType = (member: any) => getTypeFromSchema(member, schemaTypeMap, indentLevel, localSchemaNames);
  // 以 & 串接時，含 | 的成員需加括號以維持優先順序
  const wrapUnion = (type: string) => (type.includes('|') ? `(${type})` : type);

  const unions = [oneOf, anyOf]
    .filter((members): members is any[] => Array.isArray(members) && members.length > 0)
    .map(members => members.map(toType).join(' | '));
  const intersections = Array.isArray(allOf) ? allOf.map(toType) : [];

  if (unions.length === 0 && intersections.length === 0) return null;

  const parts: string[] = [];
  if (baseSchema.properties || baseSchema.additionalProperties) {
    parts.push(toType({ ...baseSchema, type: 'object' }));
  }
  parts.push(...intersections, ...unions);

  return parts.length === 1 ? parts[0] : parts.map(wrapUnion).join(' & ');
}

/**
 * 從參數定義中獲取 TypeScript 類型
 */
function getTypeFromParameter(param: any, schemaTypeMap: Record<string, string> = {}, localSchemaNames: Set<string> = new Set()): string {
  if (!param.schema) return 'any';
  return getTypeFromSchema(param.schema, schemaTypeMap, 0, localSchemaNames);
}
