using System;

namespace Starfall.Core.Events;

public sealed class EventBus
{
    public event Action<DamageEvent>? DamageDealt;

    public void Publish(DamageEvent message)
    {
        DamageDealt?.Invoke(message);
    }
}
