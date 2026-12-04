import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import type { OpenAPIV3 } from 'openapi-types';
import { OpenApiService } from './openapi-service';
import { GroupService, type GroupConfig } from './group-service';
import { FileWriterService, type FileWriteResult } from './file-writer-service';
import { OpenApiParserService } from './openapi-parser-service';
import { generateCommonTypesFile } from '../generators/common-types-generator';
import { generateComponentSchemaFile } from '../generators/component-schema-generator';
import { generateDoNotModifyFile } from '../generators/do-not-modify-generator';
import type { GenerationOptions, CommonOptions, OperationDefinition } from '../types';
import { ApiCodeGenerator } from './api-code-generator';
import { EndpointInfoExtractor } from './endpoint-info-extractor';
import { generateUtilsFile } from '../generators/utils-generator';
import { generateTagTypesFile } from '../generators/tag-types-generator';
import { analyzeSchemaRefs } from '../utils/schema-ref-analyzer';
import { generateTypesFile } from '../generators/types-generator';

/**
 * 統一代碼生成器選項
 */
export interface UnifiedGenerationOptions extends CommonOptions {
  outputFiles: GroupConfig;
  remoteFile?: string;
}

/**
 * 統一代碼生成器結果
 */
export interface UnifiedGenerationResult {
  success: boolean;
  writtenFiles: FileWriteResult[];
  errors: Error[];
  generatedGroups: string[];
}

/**
 * 統一代碼生成器
 * 
 * 設計理念：
 * - 統一管理所有生成流程
 * - 內建 schema 處理和存儲
 * - 提供準備、生成、發佈的分階段操作
 * - 避免重複初始化和處理
 * 
 * 使用方式：
 * 1. prepare() - 準備階段：解析 schema、初始化服務
 * 2. generateContent() - 生成階段：產生所有內容但不寫檔
 * 3. release() - 發佈階段：統一寫入所有檔案
 */
export class UnifiedCodeGenerator {
  private _options: UnifiedGenerationOptions;

  private openApiService = new OpenApiService();
  private groupService = new GroupService();
  private fileWriterService = new FileWriterService();
  
  // 內部狀態存儲
  private openApiDoc: OpenAPIV3.Document | null = null;
  private parserService: OpenApiParserService | null = null;
  private schemaInterfaces: Record<string, ts.InterfaceDeclaration | ts.TypeAliasDeclaration> = {};
  private actualSchemaFile: string = '';
  
  // 生成內容存儲
  private generatedContent: {
    groups: Array<{
      groupKey: string;
      outputPath: string;
      content: any;
    }>;
    commonTypes: string;
    componentSchema: string;
    doNotModify: string;
    utils: string;
    tagTypes: string;
  } = {
    groups: [],
    commonTypes: '',
    componentSchema: '',
    doNotModify: '',
    utils: '',
    tagTypes: ''
  };

  // 收集所有 tags
  private allTags: Set<string> = new Set();

  // 收集每個 group 的 operation definitions（用於 schema 引用分析）
  private groupOperationDefs: Map<string, OperationDefinition[]> = new Map();
  // 收集每個 group 的生成選項（用於重新生成 types）
  private groupGenerationOptions: Map<string, GenerationOptions> = new Map();


  constructor(options: UnifiedGenerationOptions) {
    this._options = options;
  }



  /**
   * 一次性生成（整合所有階段）
   */
  async generateAll(): Promise<UnifiedGenerationResult> {
    await this.prepare();

    // 生成各API文件（第一階段：生成所有 group 的內容）
    await this.generateApi();

    // 分析 schema 引用並拆分（第二階段：將 group-local schema 移到各 group 的 types.ts）
    this.splitSchemaByUsage();

    // 生成共用
    this.generateCommonTypesContent();
    this.generateSchemaContent();
    this.generateUtilsContent();
    this.generateDoNotModifyContent();
    this.generateTagTypesContent();

    return await this.release();
  }



  /**
   * 準備階段：解析 schema 並初始化所有服務
   */
  async prepare(): Promise<void> {
    // console.log('UnifiedCodeGenerator: 準備階段開始...');
    
    // 步驟 1: 解析實際的 schema 檔案路徑
    this.actualSchemaFile = this._options.schemaFile;
    if (this._options.remoteFile) {
      this.actualSchemaFile = await this.openApiService.downloadSchema(
        this._options.remoteFile,
        this._options.schemaFile,
        this._options.patToken
      );
    }

    // 步驟 2: 獲取 OpenAPI 文檔（只初始化一次）
    this.openApiDoc = await this.openApiService.getDocument(
      this.actualSchemaFile,
      this._options.httpResolverOptions
    );

    // 步驟 3: 初始化解析器服務並處理 schema
    this.parserService = new OpenApiParserService(this.openApiDoc, this._options);
    this.parserService.initialize();

    // 步驟 4: 提取並儲存 schema interfaces
    const apiGen = this.parserService.getApiGenerator();
    this.schemaInterfaces = apiGen.aliases.reduce<Record<string, ts.InterfaceDeclaration | ts.TypeAliasDeclaration>>((curr, alias) => {
      if (ts.isInterfaceDeclaration(alias) || ts.isTypeAliasDeclaration(alias)) {
        const name = alias.name.text;
        return {
          ...curr,
          [name]: alias,
        };
      }
      return curr;
    }, {});

    // console.log('UnifiedCodeGenerator: 準備階段完成');
  }



  /**
   * 生成階段：產生所有內容但不寫檔
   */
  async generateApi(): Promise<void> {
    if (!this.openApiDoc || !this.parserService) {
      throw new Error('請先調用 prepare() 方法');
    }

    // console.log('UnifiedCodeGenerator: 內容生成階段開始...');

    // 獲取所有 API 接口Path並分組
    const paths = this.openApiService.getPaths(this.openApiDoc);
    const groupInfos = this.groupService.groupPaths(paths, this._options.outputFiles);

    // 為每個群組生成內容
    for (const groupInfo of Object.values(groupInfos)) {
      try {
        const groupContent = await this.generateApiGroupContent(
          this._options,
          groupInfo
        );

        // 檢查群組是否有任何有效的 endpoint
        if (groupContent.operationNames.length > 0) {
          this.generatedContent.groups.push({
            groupKey: groupInfo.groupKey,
            outputPath: groupInfo.outputPath,
            content: groupContent
          });

          // 收集此群組的所有 tags
          if (groupContent.tags && Array.isArray(groupContent.tags)) {
            groupContent.tags.forEach((tag: string) => this.allTags.add(tag));
          }
        }
        // 如果沒有任何 endpoint，則跳過此群組，不創建資料夾
      } catch (error) {
        throw new Error(`群組 ${groupInfo.groupKey} 生成失敗: ${error}`);
      }
    }

    // console.log('UnifiedCodeGenerator: 內容生成階段完成');
  }



  /**
   * 分析 schema 引用，將只被單一 group 使用的 schema 移到該 group 的 types.ts
   */
  private splitSchemaByUsage(): void {
    if (!this.openApiDoc || this.groupOperationDefs.size === 0) return;

    // 獲取 OpenAPI 原始 schema 定義（用於遞迴分析 $ref 依賴）
    const rawSchemas = this.openApiDoc.components?.schemas ?? {};
    const allSchemaNames = Object.keys(this.schemaInterfaces);
    const schemaAliasMap = this.parserService?.getSchemaAliasMap() ?? {};

    // 分析引用
    const analysis = analyzeSchemaRefs(
      this.groupOperationDefs,
      rawSchemas as Record<string, any>,
      allSchemaNames,
      schemaAliasMap
    );

    // 儲存 shared schema 名稱（供 generateSchemaContent 使用）
    this.sharedSchemaNames = analysis.sharedSchemas;

    // 為每個 group 重新生成 types.ts（包含 local schema 定義）
    for (const group of this.generatedContent.groups) {
      const localNames = analysis.groupLocalSchemas.get(group.groupKey);
      if (!localNames || localNames.size === 0) continue;

      const groupOptions = this.groupGenerationOptions.get(group.groupKey);
      if (!groupOptions || !this.parserService) continue;

      // 收集 local schema interfaces
      const localSchemaInterfaces: Record<string, ts.InterfaceDeclaration | ts.TypeAliasDeclaration> = {};
      for (const name of localNames) {
        if (this.schemaInterfaces[name]) {
          localSchemaInterfaces[name] = this.schemaInterfaces[name];
        }
      }

      // 獲取 endpoint infos（需要重新提取以重新生成 types）
      const infoExtractor = new EndpointInfoExtractor(groupOptions);
      const operationDefs = this.groupOperationDefs.get(group.groupKey) ?? [];
      const endpointInfos = infoExtractor.extractEndpointInfos(operationDefs);

      const generatorOptions = {
        ...groupOptions,
        apiConfiguration: groupOptions.apiConfiguration || {
          file: '@/store/webapi',
          importName: 'WebApiConfiguration'
        }
      };

      // 重新生成 types.ts，帶入 local schema 資訊
      const newTypesContent = generateTypesFile(
        endpointInfos,
        generatorOptions,
        this.schemaInterfaces,
        operationDefs,
        {
          localSchemaInterfaces,
          localSchemaNames: localNames,
        },
        schemaAliasMap
      );

      group.content.files.types = newTypesContent;
    }
  }

  // 儲存 shared schema 名稱（只有這些會寫入 schema.ts）
  private sharedSchemaNames: Set<string> | null = null;

  /**
   * 生成 common types
   */
  private async generateCommonTypesContent(): Promise<void> {
    this.generatedContent.commonTypes = generateCommonTypesFile();
  }

  /**
   * 生成Schema（只包含 shared types，排除 group-local 和未使用的 types）
   */
  private async generateSchemaContent(): Promise<void> {
    this.generatedContent.componentSchema = generateComponentSchemaFile(
      this.schemaInterfaces,
      this.sharedSchemaNames ?? undefined
    );
  }

  /**
   * 生成 DO_NOT_MODIFY.md
   */
  private async generateDoNotModifyContent(): Promise<void> {
    this.generatedContent.doNotModify = generateDoNotModifyFile();
  }


  /**
   * 生成 Utils Function
   */
  private async generateUtilsContent(): Promise<void> {
    this.generatedContent.utils = generateUtilsFile();
  }

  /**
   * 生成 Tag Types
   */
  private async generateTagTypesContent(): Promise<void> {
    const tagsArray = Array.from(this.allTags);
    this.generatedContent.tagTypes = generateTagTypesFile(tagsArray);
  }




  /**
   * 發佈階段：統一寫入所有檔案
   */
  async release(): Promise<UnifiedGenerationResult> {
    const results: FileWriteResult[] = [];
    const errors: Error[] = [];
    const generatedGroups: string[] = [];

    // console.log('UnifiedCodeGenerator: 發佈階段開始...');

    try {
      // 計算輸出根目錄
      const outputDir = this.generatedContent.groups[0] ?
        path.dirname(path.dirname(this.generatedContent.groups[0].outputPath)) :
        './generated';
      const resolvedOutputDir = path.resolve(process.cwd(), outputDir);

      // 清除輸出目錄（保留 enhanceEndpoints.ts）
      if (fs.existsSync(resolvedOutputDir)) {
        this.cleanOutputDirectory(resolvedOutputDir);
      }

      // 寫入群組檔案
      for (const group of this.generatedContent.groups) {
        try {
          if (group.content?.files) {
            const groupOutputDir = path.dirname(group.outputPath);
            // RTK Query 模式 (唯一支援模式)
            const groupResults = await this.fileWriterService.writeGroupFiles(
              groupOutputDir,
              {
                types: group.content.files.types,
                queryService: group.content.files.queryService,
                enhanceEndpoints: group.content.files.enhanceEndpoints,
                index: group.content.files.index
              }
            );

            results.push(...groupResults);
            generatedGroups.push(group.groupKey);
          }
        } catch (error) {
          errors.push(new Error(`寫入群組 ${group.groupKey} 失敗: ${error}`));
        }
      }

      // 寫入共用檔案 (包含 DO_NOT_MODIFY.md)
      if (this.generatedContent.commonTypes || this.generatedContent.doNotModify || this.generatedContent.utils) {
        const sharedResults = await this.fileWriterService.writeSharedFiles(
          outputDir,
          {
            commonTypes: this.generatedContent.commonTypes || undefined,
            doNotModify: this.generatedContent.doNotModify || undefined,
            utils: this.generatedContent.utils || undefined
          }
        );
        results.push(...sharedResults);
      }

      // 寫入 tagTypes.ts
      if (this.generatedContent.tagTypes) {
        const tagTypesResult = await this.fileWriterService.writeFile(
          path.join(outputDir, 'tagTypes.ts'),
          this.generatedContent.tagTypes
        );
        results.push(tagTypesResult);
      }

      // 寫入 component schema
      if (this.generatedContent.componentSchema) {
        const schemaResults = await this.fileWriterService.writeSchemaFile(
          outputDir,
          this.generatedContent.componentSchema
        );
        results.push(...schemaResults);
      }

      // 主 index.ts 由使用者自行管理，不自動產出

    } catch (error) {
      errors.push(error as Error);
    }

    // console.log('UnifiedCodeGenerator: 發佈階段完成');

    return {
      success: errors.length === 0,
      writtenFiles: results,
      errors,
      generatedGroups
    };
  }


  /**
   * 清除輸出目錄，保留 enhanceEndpoints.ts
   */
  private cleanOutputDirectory(dirPath: string): void {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });

    for (const entry of entries) {
      const fullPath = path.join(dirPath, entry.name);

      if (entry.isDirectory()) {
        // 遞迴處理子目錄：只保留 enhanceEndpoints.ts
        this.cleanSubDirectory(fullPath);
      } else {
        // 根目錄下的檔案直接刪除（會重新生成）
        fs.unlinkSync(fullPath);
      }
    }
  }

  /**
   * 清除子目錄，保留 enhanceEndpoints.ts，若目錄變空則刪除
   */
  private cleanSubDirectory(dirPath: string): void {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });

    for (const entry of entries) {
      const fullPath = path.join(dirPath, entry.name);

      if (entry.name === 'enhanceEndpoints.ts') {
        continue; // 保留
      }

      if (entry.isDirectory()) {
        fs.rmSync(fullPath, { recursive: true, force: true });
      } else {
        fs.unlinkSync(fullPath);
      }
    }

    // 如果子目錄只剩 enhanceEndpoints.ts 或已空，但此群組不在新生成列表中，則整個刪除
    const remaining = fs.readdirSync(dirPath);
    if (remaining.length === 0) {
      fs.rmdirSync(dirPath);
    }
  }

  /**
   * 為單一群組生成內容
   */
  private async generateApiGroupContent(
    options: UnifiedGenerationOptions,
    groupInfo: { groupKey: string; paths: string[]; outputPath: string }
  ): Promise<any> {
    const { outputFiles, ...commonConfig } = options;

    // 建立群組特定的生成選項
    const groupOptions: GenerationOptions = {
      ...commonConfig,
      schemaFile: this.actualSchemaFile,
      outputFile: groupInfo.outputPath,
      sharedTypesFile: `${outputFiles.outputDir}/common-types.ts`,
      filterEndpoints: this.groupService.createGroupFilter(groupInfo.groupKey, outputFiles),
      queryMatch: outputFiles.queryMatch,
      groupKey: groupInfo.groupKey,
    };

    // 使用新的 ApiCodeGenerator 生成程式碼，重用已處理的 v3Doc
    if (!this.openApiDoc || !this.parserService) {
      throw new Error('OpenAPI 文檔未初始化，請先調用 prepare()');
    }

    // 收集此 group 的 operation definitions（用於後續 schema 引用分析）
    const groupOpDefs = this.parserService.getOperationDefinitions(groupOptions.filterEndpoints);
    this.groupOperationDefs.set(groupInfo.groupKey, groupOpDefs);
    this.groupGenerationOptions.set(groupInfo.groupKey, groupOptions);

    const apiGenerator = new ApiCodeGenerator(this.parserService, groupOptions);
    const result = await apiGenerator.generate();

    return result;
  }

  /**
   * 生成主 index.ts 檔案
   */
  private generateMainIndex(generatedGroups: string[]): string {
    const groupExports = generatedGroups.map(groupKey => `export * from "./${groupKey}";`).join('\n');

    return `/* eslint-disable */
// [Warning] Generated automatically - do not edit manually

export * from "./schema";
${groupExports}
`;
  }

}