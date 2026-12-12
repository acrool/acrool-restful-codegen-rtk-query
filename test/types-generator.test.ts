import { getTypeFromSchema } from '../src/generators/types-generator';

/** 去掉換行與縮排，方便比對 */
const flat = (type: string) => type.replace(/\s+/g, ' ');

const NODE = { $ref: '#/components/schemas/AgentTreeNode' };

describe('getTypeFromSchema：陣列的元素型別', () => {
  test('元素是 allOf 組成的交集時加括號', () => {
    const schema = {
      type: 'array',
      items: { allOf: [NODE, { type: 'object', properties: { children: { type: 'array', items: NODE } }, required: ['children'] }] },
    };
    expect(flat(getTypeFromSchema(schema, {}, 0, new Set()))).toBe('(Schema.AgentTreeNode & { children: Schema.AgentTreeNode[]; })[]');
  });

  test('巢狀的交集陣列每一層都加括號', () => {
    const inner = { allOf: [NODE, { type: 'object', properties: { children: { type: 'array', items: NODE } }, required: ['children'] }] };
    const schema = {
      type: 'array',
      items: { allOf: [NODE, { type: 'object', properties: { children: { type: 'array', items: inner } }, required: ['children'] }] },
    };
    expect(flat(getTypeFromSchema(schema, {}, 0, new Set()))).toBe(
      '(Schema.AgentTreeNode & { children: (Schema.AgentTreeNode & { children: Schema.AgentTreeNode[]; })[]; })[]'
    );
  });

  test('元素是聯集時加括號', () => {
    const schema = { type: 'array', items: { oneOf: [NODE, { type: 'string' }] } };
    expect(getTypeFromSchema(schema, {}, 0, new Set())).toBe('(Schema.AgentTreeNode | string)[]');
  });

  test('只有物件欄位裡有交集時不加括號', () => {
    const schema = {
      type: 'array',
      items: { type: 'object', properties: { node: { allOf: [NODE, { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] }] } }, required: ['node'] },
    };
    expect(flat(getTypeFromSchema(schema, {}, 0, new Set()))).toBe('{ node: Schema.AgentTreeNode & { id: string; }; }[]');
  });

  test('單一型別的 allOf 不加括號', () => {
    const schema = { type: 'array', items: { allOf: [NODE] } };
    expect(getTypeFromSchema(schema, {}, 0, new Set())).toBe('Schema.AgentTreeNode[]');
  });
});
