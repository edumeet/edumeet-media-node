import { isRoomServerSecret, mediaSecret, presentedSecret } from '../../src/common/secret';

test('takes --secret when it is given', () => {
	expect(mediaSecret('from-argv', { MEDIA_SECRET: 'from-env' })).toBe('from-argv');
	expect(mediaSecret(12345, { MEDIA_SECRET: 'from-env' })).toBe('12345');
});

test('falls back to MEDIA_SECRET, so the secret can stay off the command line', () => {
	expect(mediaSecret(undefined, { MEDIA_SECRET: 'from-env' })).toBe('from-env');
	// --secret without a value
	expect(mediaSecret(true, { MEDIA_SECRET: 'from-env' })).toBe('from-env');
	expect(mediaSecret('', { MEDIA_SECRET: 'from-env' })).toBe('from-env');
});

test('has no secret when neither is set', () => {
	expect(mediaSecret(undefined, {})).toBeUndefined();
	expect(mediaSecret(undefined, { MEDIA_SECRET: '' })).toBeUndefined();
	expect(mediaSecret(true, {})).toBeUndefined();
	expect(mediaSecret('', { MEDIA_SECRET: '' })).toBeUndefined();
});

describe('the secret a room server presents', () => {
	test('is accepted when it is the node\'s secret', () => {
		expect(isRoomServerSecret('s3cret', 's3cret')).toBe(true);
	});

	test('is refused when it is another one', () => {
		expect(isRoomServerSecret('other', 's3cret')).toBe(false);
		expect(isRoomServerSecret('s3cret ', 's3cret')).toBe(false);
	});

	// A handshake without the parameter has undefined, a repeated parameter an array.
	test('is refused when it is missing or not one string', () => {
		expect(isRoomServerSecret(undefined, 's3cret')).toBe(false);
		expect(isRoomServerSecret('', 's3cret')).toBe(false);
		expect(isRoomServerSecret([ 's3cret' ], 's3cret')).toBe(false);
		expect(isRoomServerSecret([ 's3cret', 's3cret' ], 's3cret')).toBe(false);
	});

	// The node does not start without a secret. If it ever ran without one, a connection
	// that presents none must not match it.
	test('is refused when the node has no secret', () => {
		expect(isRoomServerSecret(undefined, undefined)).toBe(false);
		expect(isRoomServerSecret('', '')).toBe(false);
		expect(isRoomServerSecret('undefined', undefined)).toBe(false);
	});
});

describe('the secret a connection presents', () => {
	test('is the one in the handshake body', () => {
		expect(presentedSecret({ auth: { secret: 's3cret' }, query: {} })).toBe('s3cret');
	});

	test('is the one in the query, which a room server from before sends', () => {
		expect(presentedSecret({ auth: {}, query: { secret: 's3cret' } })).toBe('s3cret');
		expect(presentedSecret({ query: { secret: 's3cret' } })).toBe('s3cret');
	});

	test('is the one in the body when both are there', () => {
		expect(presentedSecret({ auth: { secret: 'body' }, query: { secret: 'query' } })).toBe('body');
		expect(isRoomServerSecret(presentedSecret({ auth: { secret: 'wrong' }, query: { secret: 's3cret' } }), 's3cret')).toBe(false);
	});

	test('is the query\'s when the body has no text', () => {
		expect(presentedSecret({ auth: { secret: '' }, query: { secret: 's3cret' } })).toBe('s3cret');
		expect(presentedSecret({ auth: { secret: [ 'x' ] }, query: { secret: 's3cret' } })).toBe('s3cret');
	});

	test('is refused when it is missing, or not one string, in both places', () => {
		expect(isRoomServerSecret(presentedSecret({ auth: {}, query: {} }), 's3cret')).toBe(false);
		expect(isRoomServerSecret(presentedSecret({}), 's3cret')).toBe(false);
		expect(isRoomServerSecret(presentedSecret({ auth: { secret: { a: 1 } }, query: { secret: [ 's3cret', 's3cret' ] } }), 's3cret')).toBe(false);
	});
});
