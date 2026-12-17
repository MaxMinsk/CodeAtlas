using Starfall.Core.Combat;

namespace Starfall.Core.Characters;

public sealed class Player : Character
{
    public string Name { get; }
    public Weapon Weapon { get; }

    public Player(string name, Weapon weapon)
    {
        Name = name;
        Weapon = weapon;
        Armor = 5;
    }
}
