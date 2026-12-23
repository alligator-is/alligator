//! What the file of `alligator types --lang rust` offers besides the methods, only the
//! blocks it uses.

//# MapKey
/// Key of a map: a text or an integer.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum MapKey {
    Int(i128),
    Text(String),
}

impl From<&str> for MapKey {
    fn from(s: &str) -> Self {
        MapKey::Text(s.into())
    }
}

impl From<u64> for MapKey {
    fn from(n: u64) -> Self {
        MapKey::Int(n.into())
    }
}

//# Stream
/// A running call with typed items, for the functions `stream_…` of this file. Dropping it
/// cancels the call.
pub struct Stream<Input, Item, Output> {
    /// The stream of the library.
    pub raw: alligator::Stream,
    types: PhantomData<fn(Input) -> (Item, Output)>,
}

/// The next item, `None` at the end.
pub async fn stream_recv<Input, Item: wire::Wire, Output>(
    s: &Stream<Input, Item, Output>,
) -> Result<Option<Item>, CallError> {
    wire::recv(&s.raw).await
}

/// The result after the last item.
pub async fn stream_result<Input, Item, Output: wire::Wire>(
    s: &Stream<Input, Item, Output>,
) -> Result<Output, CallError> {
    wire::typed("result", alligator::stream_result(&s.raw).await?)
}

//# duplex
/// Sends an item; waits while the other side takes no more.
pub async fn stream_send<Input: wire::Wire, Item, Output>(
    s: &Stream<Input, Item, Output>,
    item: Input,
) -> Result<(), CallError> {
    alligator::stream_send(&s.raw, item.write()).await
}

/// Ends the input.
pub fn stream_close_send<Input, Item, Output>(
    s: &Stream<Input, Item, Output>,
) -> Result<(), CallError> {
    alligator::stream_close_send(&s.raw)
}
